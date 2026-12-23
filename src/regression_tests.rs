// src/regression_tests.rs
//! Regression tests on the real schema (all migrations, in-memory database):
//! permission checks that used to be missing and the experiment reservation
//! bookkeeping.

use std::sync::Arc;

use actix_web::{http::StatusCode, test::TestRequest, web, HttpMessage, HttpRequest, ResponseError};
use chrono::Utc;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::SqlitePool;

use crate::auth::{AuthService, Claims, UserRole};
use crate::auth_handlers::{check_room_permission, require_permission_key, RoomAction};
use crate::config::Config;
use crate::experiment_handlers::{
    add_reagent_to_experiment, remove_reagent_from_experiment, AddReagentToExperimentRequest,
};
use crate::AppState;

/// One connection: every connection of an in-memory SQLite gets its own database
async fn setup() -> web::Data<Arc<AppState>> {
    let options: SqliteConnectOptions = "sqlite::memory:".parse::<SqliteConnectOptions>().unwrap().foreign_keys(true);
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .unwrap();
    crate::db::run_migrations(&pool).await.unwrap();

    for (id, role) in [("u-admin", "admin"), ("u-res", "researcher"), ("u-view", "viewer")] {
        sqlx::query(
            "INSERT INTO users (id, username, email, password_hash, role, is_active, created_at, updated_at) \
             VALUES (?, ?, ?, 'x', ?, 1, datetime('now'), datetime('now'))",
        )
        .bind(id)
        .bind(format!("user-{}", role))
        .bind(format!("{}@lims.local", role))
        .bind(role)
        .execute(&pool)
        .await
        .unwrap();
    }

    web::Data::new(Arc::new(AppState { db_pool: pool, config: Config::default() }))
}

fn request_as(user_id: &str, role: UserRole) -> HttpRequest {
    let req = TestRequest::default().to_http_request();
    let now = Utc::now().timestamp();
    req.extensions_mut().insert(Claims {
        sub: user_id.to_string(),
        username: user_id.to_string(),
        email: format!("{}@lims.local", user_id),
        role,
        exp: now + 3600,
        iat: now,
    });
    req
}

async fn set_permissions(pool: &SqlitePool, user_id: &str, json: &str) {
    sqlx::query("INSERT INTO user_permissions (user_id, permissions) VALUES (?, ?)")
        .bind(user_id)
        .bind(json)
        .execute(pool)
        .await
        .unwrap();
}

async fn add_batch(pool: &SqlitePool, id: &str, quantity: f64) {
    sqlx::query(
        "INSERT OR IGNORE INTO reagents (id, name, status, created_at, updated_at) \
         VALUES ('r1', 'Acetone', 'active', datetime('now'), datetime('now'))",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO batches (id, reagent_id, batch_number, quantity, original_quantity, unit, \
                              received_date, status, created_at, updated_at) \
         VALUES (?, 'r1', ?, ?, ?, 'g', datetime('now'), 'available', datetime('now'), datetime('now'))",
    )
    .bind(id)
    .bind(format!("B-{}", id))
    .bind(quantity)
    .bind(quantity)
    .execute(pool)
    .await
    .unwrap();
}

async fn add_experiment(pool: &SqlitePool, id: &str) {
    sqlx::query(
        "INSERT INTO experiments (id, title, experiment_date, status, start_date, created_at, updated_at) \
         VALUES (?, 'Test', datetime('now'), 'planned', datetime('now'), datetime('now'), datetime('now'))",
    )
    .bind(id)
    .execute(pool)
    .await
    .unwrap();
}

async fn reserved(pool: &SqlitePool, batch_id: &str) -> f64 {
    sqlx::query_scalar("SELECT reserved_quantity FROM batches WHERE id = ?")
        .bind(batch_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn reserve(
    state: &web::Data<Arc<AppState>>,
    experiment_id: &str,
    batch_id: &str,
    quantity: f64,
) -> StatusCode {
    let body = web::Json(AddReagentToExperimentRequest {
        batch_id: batch_id.to_string(),
        quantity_used: quantity,
        notes: None,
    });
    match add_reagent_to_experiment(
        state.clone(),
        web::Path::from(experiment_id.to_string()),
        body,
        "u-res".to_string(),
    )
    .await
    {
        Ok(resp) => resp.status(),
        Err(e) => e.status_code(),
    }
}

// ==================== PERMISSIONS ====================

#[actix_rt::test]
async fn storage_layout_needs_edit_room_permission() {
    let state = setup().await;
    let pool = &state.db_pool;

    let viewer = request_as("u-view", UserRole::Viewer);
    let err = check_room_permission(&viewer, RoomAction::Edit, pool).await.unwrap_err();
    assert_eq!(err.status_code(), StatusCode::FORBIDDEN);

    let researcher = request_as("u-res", UserRole::Researcher);
    assert!(check_room_permission(&researcher, RoomAction::Edit, pool).await.is_ok());

    // custom permissions override the role in both directions
    set_permissions(pool, "u-view", r#"{"edit_room": true}"#).await;
    assert!(check_room_permission(&viewer, RoomAction::Edit, pool).await.is_ok());
    set_permissions(pool, "u-res", r#"{"edit_room": false}"#).await;
    assert!(check_room_permission(&researcher, RoomAction::Edit, pool).await.is_err());
}

#[actix_rt::test]
async fn use_batch_permission_can_be_revoked() {
    let state = setup().await;
    let pool = &state.db_pool;
    let viewer = request_as("u-view", UserRole::Viewer);

    // default: every role may write off stock
    assert!(require_permission_key(&viewer, pool, "use_batch", UserRole::can_use_batches).await.is_ok());

    set_permissions(pool, "u-view", r#"{"view_batch": true, "use_batch": false}"#).await;
    let err = require_permission_key(&viewer, pool, "use_batch", UserRole::can_use_batches)
        .await
        .unwrap_err();
    assert_eq!(err.status_code(), StatusCode::FORBIDDEN);

    // admins are never locked out
    let admin = request_as("u-admin", UserRole::Admin);
    set_permissions(pool, "u-admin", r#"{"use_batch": false}"#).await;
    assert!(require_permission_key(&admin, pool, "use_batch", UserRole::can_use_batches).await.is_ok());
}

// ==================== EXPERIMENT RESERVATIONS ====================

#[actix_rt::test]
async fn reservation_never_exceeds_free_stock() {
    let state = setup().await;
    let pool = &state.db_pool;
    add_batch(pool, "b1", 10.0).await;
    // a batch can be linked to an experiment once, so each request is its own experiment
    for e in ["e1", "e2", "e3", "e4"] {
        add_experiment(pool, e).await;
    }

    assert_eq!(reserve(&state, "e1", "b1", 6.0).await, StatusCode::CREATED);
    assert_eq!(reserve(&state, "e2", "b1", 6.0).await, StatusCode::BAD_REQUEST);
    assert_eq!(reserved(pool, "b1").await, 6.0);

    // the refused request left no link behind
    let links: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM experiment_reagents WHERE batch_id = 'b1'")
        .fetch_one(pool)
        .await
        .unwrap();
    assert_eq!(links, 1);

    // exactly the rest is still reservable
    assert_eq!(reserve(&state, "e3", "b1", 4.0).await, StatusCode::CREATED);
    assert_eq!(reserved(pool, "b1").await, 10.0);

    // linking the same batch to the same experiment again is a conflict (409,
    // it used to surface as a 500) and must not leave a reservation behind
    assert_eq!(reserve(&state, "e3", "b1", 0.0001).await, StatusCode::UNPROCESSABLE_ENTITY);
    sqlx::query("UPDATE batches SET quantity = 20, original_quantity = 20 WHERE id = 'b1'")
        .execute(pool)
        .await
        .unwrap();
    assert_eq!(reserve(&state, "e3", "b1", 1.0).await, StatusCode::CONFLICT);
    assert_eq!(reserved(pool, "b1").await, 10.0);
    assert_eq!(reserve(&state, "e4", "b1", 1.0).await, StatusCode::CREATED);
    assert_eq!(reserved(pool, "b1").await, 11.0);
}

#[actix_rt::test]
async fn reservation_tolerates_float_noise() {
    let state = setup().await;
    let pool = &state.db_pool;
    add_batch(pool, "b1", 0.3).await;
    for e in ["e1", "e2", "e3"] {
        add_experiment(pool, e).await;
    }

    // 0.3 - 0.1 = 0.19999999999999998 in f64; 0.2 is still free
    assert_eq!(reserve(&state, "e1", "b1", 0.1).await, StatusCode::CREATED);
    assert_eq!(reserve(&state, "e2", "b1", 0.2).await, StatusCode::CREATED);
    assert_eq!(reserve(&state, "e3", "b1", 0.01).await, StatusCode::BAD_REQUEST);
}

#[actix_rt::test]
async fn deleted_batch_cannot_be_reserved() {
    let state = setup().await;
    let pool = &state.db_pool;
    add_batch(pool, "b1", 10.0).await;
    add_experiment(pool, "e1").await;
    sqlx::query("UPDATE batches SET deleted_at = datetime('now') WHERE id = 'b1'")
        .execute(pool)
        .await
        .unwrap();

    assert_eq!(reserve(&state, "e1", "b1", 1.0).await, StatusCode::NOT_FOUND);
    assert_eq!(reserved(pool, "b1").await, 0.0);
}

#[actix_rt::test]
async fn removing_a_link_twice_releases_once() {
    let state = setup().await;
    let pool = &state.db_pool;
    add_batch(pool, "b1", 10.0).await;
    add_experiment(pool, "e1").await;
    add_experiment(pool, "e2").await;
    assert_eq!(reserve(&state, "e1", "b1", 3.0).await, StatusCode::CREATED);
    assert_eq!(reserve(&state, "e2", "b1", 4.0).await, StatusCode::CREATED);

    let link: String = sqlx::query_scalar(
        "SELECT id FROM experiment_reagents WHERE experiment_id = 'e1' AND planned_quantity = 3.0",
    )
    .fetch_one(pool)
    .await
    .unwrap();

    let remove = |link: String| {
        let state = state.clone();
        async move {
            remove_reagent_from_experiment(
                state,
                web::Path::from(("e1".to_string(), link)),
                "u-res".to_string(),
            )
            .await
            .map(|r| r.status())
            .map_err(|e| e.status_code())
        }
    };

    assert_eq!(remove(link.clone()).await, Ok(StatusCode::OK));
    assert_eq!(reserved(pool, "b1").await, 4.0);
    assert_eq!(remove(link).await, Err(StatusCode::NOT_FOUND));
    assert_eq!(reserved(pool, "b1").await, 4.0, "the other reservation must stay");
}

// ==================== AUTH SETTINGS ====================

#[test]
fn token_lifetime_follows_configuration() {
    let secret = "0123456789abcdef0123456789abcdef";
    assert_eq!(AuthService::new(secret).token_ttl_seconds(), 24 * 3600);
    assert_eq!(AuthService::new(secret).with_token_expiration_hours(8).token_ttl_seconds(), 8 * 3600);
    // a zero or negative setting must not produce tokens that are born expired
    assert_eq!(AuthService::new(secret).with_token_expiration_hours(0).token_ttl_seconds(), 3600);
}

// ==================== JWT ROTATION ====================

fn test_user() -> crate::auth::User {
    crate::auth::User {
        id: "u-res".to_string(),
        username: "user-researcher".to_string(),
        email: "researcher@lims.local".to_string(),
        password_hash: String::new(),
        name: None,
        role: "researcher".to_string(),
        is_active: true,
        last_login: None,
        created_at: Utc::now(),
        updated_at: Utc::now(),
        failed_login_attempts: 0,
        locked_until: None,
    }
}

#[test]
fn rotation_keeps_current_sessions_and_drops_older_ones() {
    let auth = AuthService::new("first-secret-0123456789abcdef0123456789");
    let before = auth.generate_token(&test_user()).unwrap();

    auth.rotate("second-secret-0123456789abcdef012345678");
    assert!(auth.verify_token(&before).is_ok(), "a token issued before the rotation still works");
    let after = auth.generate_token(&test_user()).unwrap();
    assert!(auth.verify_token(&after).is_ok());

    // A restart with both secrets from the env file keeps both generations
    let restarted = AuthService::new("second-secret-0123456789abcdef012345678")
        .with_previous_secret(Some("first-secret-0123456789abcdef0123456789"));
    assert!(restarted.verify_token(&before).is_ok());
    assert!(restarted.verify_token(&after).is_ok());

    // Only one previous secret is kept
    auth.rotate("third-secret-0123456789abcdef0123456789");
    assert!(auth.verify_token(&after).is_ok());
    assert!(auth.verify_token(&before).is_err(), "two rotations back is no longer accepted");
    assert!(auth.verify_token("not-a-token").is_err());
}

#[actix_rt::test]
async fn rotation_updates_env_file_and_running_service() {
    let state = setup().await;
    let pool = &state.db_pool;
    crate::jwt_rotation::init_rotation_table(pool).await.unwrap();

    let dir = tempfile::tempdir().unwrap();
    let env_path = dir.path().join(".env");
    std::fs::write(&env_path, "DATABASE_URL=lims.db\nJWT_SECRET=first-secret-0123456789abcdef0123456789\nLIMS_PORT=8080\n").unwrap();
    let env_path = env_path.to_string_lossy().to_string();

    let auth = AuthService::new("first-secret-0123456789abcdef0123456789");
    let before = auth.generate_token(&test_user()).unwrap();

    crate::jwt_rotation::rotate_jwt_secret(pool, &env_path, &auth).await.unwrap();

    let new_secret = auth.current_secret();
    assert_ne!(new_secret, "first-secret-0123456789abcdef0123456789");
    let written = std::fs::read_to_string(&env_path).unwrap();
    assert!(written.contains(&format!("JWT_SECRET={}\n", new_secret)));
    assert!(written.contains("JWT_SECRET_PREVIOUS=first-secret-0123456789abcdef0123456789\n"));
    assert!(written.contains("DATABASE_URL=lims.db\n") && written.contains("LIMS_PORT=8080\n"), "other settings untouched");
    assert!(auth.verify_token(&before).is_ok());

    let active: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM jwt_rotation_log WHERE is_active = 1")
        .fetch_one(pool).await.unwrap();
    assert_eq!(active, 1);
}

#[actix_rt::test]
async fn failed_env_write_leaves_the_secret_unchanged() {
    let state = setup().await;
    let pool = &state.db_pool;
    crate::jwt_rotation::init_rotation_table(pool).await.unwrap();
    let auth = AuthService::new("first-secret-0123456789abcdef0123456789");

    let result = crate::jwt_rotation::rotate_jwt_secret(pool, "/nonexistent-dir/for-test/.env", &auth).await;
    assert!(result.is_err());
    assert_eq!(auth.current_secret(), "first-secret-0123456789abcdef0123456789");
}

// ==================== FILE LINKS ====================

#[test]
fn file_link_is_bound_to_one_file_and_is_not_a_session() {
    let auth = AuthService::new("first-secret-0123456789abcdef0123456789");
    let link = auth.sign_file_link("file-1", 300).unwrap();

    assert!(auth.verify_file_link(&link, "file-1"));
    assert!(!auth.verify_file_link(&link, "file-2"), "a link opens only its own file");
    assert!(auth.verify_token(&link).is_err(), "a file link is not a session token");

    let session = auth.generate_token(&test_user()).unwrap();
    assert!(!auth.verify_file_link(&session, "file-1"), "a session token is not a file link");

    let expired = auth.sign_file_link("file-1", -10).unwrap();
    assert!(!auth.verify_file_link(&expired, "file-1"));

    // links issued just before a rotation still open
    auth.rotate("second-secret-0123456789abcdef012345678");
    assert!(auth.verify_file_link(&link, "file-1"));
}

// ==================== PERMISSIONS: ONE SOURCE ====================

#[actix_rt::test]
async fn view_and_maintenance_keys_are_enforced() {
    use crate::auth_handlers::{check_batch_permission_async, check_equipment_permission, BatchAction, EquipmentAction};
    let state = setup().await;
    let pool = &state.db_pool;
    let viewer = request_as("u-view", UserRole::Viewer);

    assert!(check_batch_permission_async(&viewer, BatchAction::View, pool).await.is_ok());
    assert!(check_equipment_permission(&viewer, EquipmentAction::Maintenance, pool).await.is_err());

    // viewing switched off, maintenance switched on
    set_permissions(pool, "u-view", r#"{"view_batch": false, "manage_maintenance": true}"#).await;
    assert!(check_batch_permission_async(&viewer, BatchAction::View, pool).await.is_err());
    assert!(check_equipment_permission(&viewer, EquipmentAction::Maintenance, pool).await.is_ok());
    assert!(check_equipment_permission(&viewer, EquipmentAction::Edit, pool).await.is_err());
}

#[actix_rt::test]
async fn storage_delete_needs_delete_room() {
    let state = setup().await;
    let pool = &state.db_pool;
    let researcher = request_as("u-res", UserRole::Researcher);
    assert!(check_room_permission(&researcher, RoomAction::Edit, pool).await.is_ok());
    assert!(check_room_permission(&researcher, RoomAction::Delete, pool).await.is_err());
    assert!(check_room_permission(&request_as("u-admin", UserRole::Admin), RoomAction::Delete, pool).await.is_ok());
}

// ==================== BATCH EDIT KEEPS BOTTLES IN SYNC ====================

async fn add_bottles(pool: &SqlitePool, batch_id: &str, bottles: &[(f64, f64, bool)]) {
    for (i, (qty, orig, opened)) in bottles.iter().enumerate() {
        let status = crate::consumption::compute_container_status(*qty, *orig);
        sqlx::query(
            "INSERT INTO batch_containers (id, batch_id, sequence_number, quantity, original_quantity, is_opened, status, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))",
        )
        .bind(format!("{}-c{}", batch_id, i + 1))
        .bind(batch_id)
        .bind(i as i64 + 1)
        .bind(qty)
        .bind(orig)
        .bind(*opened as i32)
        .bind(status)
        .execute(pool)
        .await
        .unwrap();
    }
}

async fn edit_quantity(state: &web::Data<Arc<AppState>>, batch_id: &str, qty: f64) {
    let body: crate::models::UpdateBatchRequest =
        serde_json::from_value(serde_json::json!({ "quantity": qty })).unwrap();
    crate::batch_handlers::update_batch(
        state.clone(),
        web::Path::from(("r1".to_string(), batch_id.to_string())),
        web::Json(body),
        "u-admin".to_string(),
    )
    .await
    .unwrap();
}

/// (sealed active bottles, opened active bottles, sum of active quantity)
async fn bottle_state(pool: &SqlitePool, batch_id: &str) -> (i64, i64, f64) {
    sqlx::query_as(
        "SELECT COALESCE(SUM(CASE WHEN is_opened = 0 THEN 1 ELSE 0 END), 0), \
                COALESCE(SUM(CASE WHEN is_opened = 1 THEN 1 ELSE 0 END), 0), \
                COALESCE(SUM(quantity), 0.0) \
         FROM batch_containers WHERE batch_id = ? AND status NOT IN ('disposed', 'empty')",
    )
    .bind(batch_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

#[actix_rt::test]
async fn editing_quantity_down_removes_sealed_bottles() {
    let state = setup().await;
    let pool = &state.db_pool;
    add_batch(pool, "b1", 2500.0).await;
    sqlx::query("UPDATE batches SET pack_size = 500 WHERE id = 'b1'").execute(pool).await.unwrap();
    add_bottles(pool, "b1", &[(500.0, 500.0, false); 5]).await;

    edit_quantity(&state, "b1", 1000.0).await;
    assert_eq!(bottle_state(pool, "b1").await, (2, 0, 1000.0));

    // removed bottles are disposed and journaled, not deleted
    let disposed: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM container_events WHERE batch_id = 'b1' AND event_type = 'disposed'",
    )
    .fetch_one(pool).await.unwrap();
    assert_eq!(disposed, 3);

    // untouched batch: original follows the edit, so it is not "low stock"
    let (orig, status): (f64, String) =
        sqlx::query_as("SELECT original_quantity, status FROM batches WHERE id = 'b1'")
            .fetch_one(pool).await.unwrap();
    assert_eq!((orig, status.as_str()), (1000.0, "available"));

    edit_quantity(&state, "b1", 2000.0).await;
    assert_eq!(bottle_state(pool, "b1").await, (4, 0, 2000.0));
}

#[actix_rt::test]
async fn editing_quantity_down_keeps_opened_bottle_and_trims_rest() {
    let state = setup().await;
    let pool = &state.db_pool;
    // one opened bottle with 300 of 500 left, two sealed 500s
    add_batch(pool, "b2", 1300.0).await;
    sqlx::query("UPDATE batches SET pack_size = 500, original_quantity = 1500 WHERE id = 'b2'")
        .execute(pool).await.unwrap();
    add_bottles(pool, "b2", &[(300.0, 500.0, true), (500.0, 500.0, false), (500.0, 500.0, false)]).await;

    // 1300 -> 700: one sealed bottle goes, the rest (100) is trimmed from the opened one
    edit_quantity(&state, "b2", 700.0).await;
    assert_eq!(bottle_state(pool, "b2").await, (1, 1, 700.0));
    let opened_left: f64 = sqlx::query_scalar(
        "SELECT quantity FROM batch_containers WHERE id = 'b2-c1'",
    ).fetch_one(pool).await.unwrap();
    assert_eq!(opened_left, 200.0);

    // consumption history is kept: original moves by the same delta
    let orig: f64 = sqlx::query_scalar("SELECT original_quantity FROM batches WHERE id = 'b2'")
        .fetch_one(pool).await.unwrap();
    assert_eq!(orig, 900.0);
}

#[actix_rt::test]
async fn depleted_report_shows_used_amount() {
    let state = setup().await;
    let pool = &state.db_pool;
    add_batch(pool, "b3", 0.0).await;
    sqlx::query("UPDATE batches SET original_quantity = 500, status = 'depleted' WHERE id = 'b3'")
        .execute(pool).await.unwrap();
    for q in [200.0, 300.0] {
        sqlx::query(
            "INSERT INTO usage_logs (id, reagent_id, batch_id, user_id, quantity_used, unit, created_at) \
             VALUES (?, 'r1', 'b3', 'u-admin', ?, 'g', datetime('now'))",
        )
        .bind(uuid::Uuid::new_v4().to_string())
        .bind(q)
        .execute(pool).await.unwrap();
    }
    // a legacy depleted batch with no write-offs on record
    add_batch(pool, "b4", 0.0).await;
    sqlx::query("UPDATE batches SET original_quantity = 50, status = 'depleted' WHERE id = 'b4'")
        .execute(pool).await.unwrap();

    let body: crate::report_handlers::GenerateReportRequest =
        serde_json::from_value(serde_json::json!({ "preset": "depleted" })).unwrap();
    let resp = crate::report_handlers::generate_report(
        state.clone(), web::Json(body), TestRequest::default().to_http_request(),
    ).await.unwrap();
    let bytes = actix_web::body::to_bytes(resp.into_body()).await.unwrap();
    let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    let rows = json["data"]["data"].as_array().unwrap();
    let used = |id: &str| rows.iter().find(|r| r["id"] == id).unwrap()["used_quantity"].as_f64().unwrap();
    assert_eq!(used("b3"), 500.0);
    assert_eq!(used("b4"), 50.0);
}

// ==================== EMPTY BOTTLES / UNSPLIT BATCHES ====================

/// Two rooms, one cabinet and one shelf in each
async fn add_two_rooms(pool: &SqlitePool) {
    for (room, zone, pos) in [("Lab A", "za", "pa"), ("Lab B", "zb", "pb")] {
        let rid = format!("room-{}", zone);
        sqlx::query("INSERT INTO rooms (id, name, created_at, updated_at) VALUES (?, ?, datetime('now'), datetime('now'))")
            .bind(&rid).bind(room).execute(pool).await.unwrap();
        sqlx::query("INSERT INTO storage_zones (id, room_id, name, created_at, updated_at) VALUES (?, ?, 'Cabinet', datetime('now'), datetime('now'))")
            .bind(zone).bind(&rid).execute(pool).await.unwrap();
        sqlx::query("INSERT INTO storage_positions (id, zone_id, name, created_at, updated_at) VALUES (?, ?, 'Shelf', datetime('now'), datetime('now'))")
            .bind(pos).bind(zone).execute(pool).await.unwrap();
    }
}

async fn place(pool: &SqlitePool, container_id: &str, position_id: &str) {
    sqlx::query("INSERT INTO batch_placements (id, container_id, position_id, placed_at) VALUES (?, ?, ?, datetime('now'))")
        .bind(uuid::Uuid::new_v4().to_string()).bind(container_id).bind(position_id)
        .execute(pool).await.unwrap();
}

#[actix_rt::test]
async fn emptied_bottle_does_not_keep_its_room() {
    let state = setup().await;
    let pool = &state.db_pool;
    add_two_rooms(pool).await;
    add_batch(pool, "b5", 500.0).await;
    // bottle 1 used up in Lab A (still has its placement row), bottle 2 full in Lab B
    add_bottles(pool, "b5", &[(0.0, 500.0, true), (500.0, 500.0, false)]).await;
    place(pool, "b5-c1", "pa").await;
    place(pool, "b5-c2", "pb").await;

    // accordion: reagent batches API
    let resp = crate::batch_handlers::get_batches_for_reagent(
        state.clone(),
        web::Path::from("r1".to_string()),
        web::Query(serde_json::from_value(serde_json::json!({})).unwrap()),
    ).await.unwrap();
    let bytes = actix_web::body::to_bytes(resp.into_body()).await.unwrap();
    let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    let loc = json["data"]["data"][0]["location_summary"].as_str().unwrap_or("").to_string();
    assert!(loc.contains("Lab B"), "{loc}");
    assert!(!loc.contains("Lab A"), "{loc}");

    // reports: Rooms column
    let body: crate::report_handlers::GenerateReportRequest =
        serde_json::from_value(serde_json::json!({ "preset": "all" })).unwrap();
    let resp = crate::report_handlers::generate_report(
        state.clone(), web::Json(body), TestRequest::default().to_http_request(),
    ).await.unwrap();
    let bytes = actix_web::body::to_bytes(resp.into_body()).await.unwrap();
    let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    let row = json["data"]["data"].as_array().unwrap().iter().find(|r| r["id"] == "b5").unwrap().clone();
    assert_eq!(row["room_names"], "Lab B");
}

#[actix_rt::test]
async fn unsplit_batch_is_in_unplaced_report() {
    let state = setup().await;
    let pool = &state.db_pool;
    add_two_rooms(pool).await;
    // never split: 1200 g in 500 g packs -> 3 bottles to place
    add_batch(pool, "b6", 1200.0).await;
    sqlx::query("UPDATE batches SET pack_size = 500 WHERE id = 'b6'").execute(pool).await.unwrap();
    // split and fully placed: must not show up
    add_batch(pool, "b7", 500.0).await;
    add_bottles(pool, "b7", &[(500.0, 500.0, false)]).await;
    place(pool, "b7-c1", "pa").await;
    // split, one empty bottle without a shelf: nothing left to place
    add_batch(pool, "b8", 0.0).await;
    sqlx::query("UPDATE batches SET status = 'depleted', original_quantity = 100 WHERE id = 'b8'").execute(pool).await.unwrap();
    add_bottles(pool, "b8", &[(0.0, 100.0, true)]).await;

    let body: crate::report_handlers::GenerateReportRequest =
        serde_json::from_value(serde_json::json!({ "preset": "unplaced" })).unwrap();
    let resp = crate::report_handlers::generate_report(
        state.clone(), web::Json(body), TestRequest::default().to_http_request(),
    ).await.unwrap();
    let bytes = actix_web::body::to_bytes(resp.into_body()).await.unwrap();
    let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    let rows = json["data"]["data"].as_array().unwrap();
    let ids: Vec<&str> = rows.iter().map(|r| r["id"].as_str().unwrap()).collect();
    assert_eq!(ids, vec!["b6"]);
    assert_eq!(rows[0]["unplaced_count"], 3);
}

#[actix_rt::test]
async fn split_makes_no_empty_extra_bottle() {
    let state = setup().await;
    let pool = &state.db_pool;
    // 1.1 / 0.1 is 11.000000000000002 in floating point
    for (id, quantity, size, bottles) in [("s1", 1.1, 0.1, 11), ("s2", 1200.0, 500.0, 3), ("s3", 5.0, 25.0, 1)] {
        add_batch(pool, id, quantity).await;
        crate::container_handlers::split_batch_into_containers(
            state.clone(),
            web::Path::from(id.to_string()),
            web::Json(serde_json::from_value(serde_json::json!({ "pack_size": size })).unwrap()),
            request_as("admin", UserRole::Admin),
        ).await.unwrap();
        let (n, sum): (i64, f64) = sqlx::query_as("SELECT COUNT(*), SUM(quantity) FROM batch_containers WHERE batch_id = ?")
            .bind(id).fetch_one(pool).await.unwrap();
        assert_eq!(n, bottles, "{id}");
        assert!((sum - quantity).abs() < 1e-6, "{id}: {sum}");
    }
}

#[actix_rt::test]
async fn reagent_edit_with_empty_molecular_weight() {
    let state = setup().await;
    let pool = &state.db_pool;
    add_batch(pool, "b9", 1.0).await; // creates reagent r1
    sqlx::query("UPDATE reagents SET molecular_weight = 58.08 WHERE id = 'r1'").execute(pool).await.unwrap();
    let mw = || async {
        sqlx::query_scalar::<_, Option<f64>>("SELECT molecular_weight FROM reagents WHERE id = 'r1'")
            .fetch_one(pool).await.unwrap()
    };
    let edit = |json: serde_json::Value| {
        let state = state.clone();
        async move {
            crate::reagent_handlers::update_reagent(
                state,
                web::Path::from("r1".to_string()),
                web::Json(serde_json::from_value(json).unwrap()),
                "u-admin".to_string(),
            ).await
        }
    };

    // other fields only: molecular weight kept
    edit(serde_json::json!({ "description": "solvent" })).await.unwrap();
    assert_eq!(mw().await, Some(58.08));
    // field cleared in the form: "" -> NULL, no 400
    edit(serde_json::json!({ "name": "Acetone", "molecular_weight": "" })).await.unwrap();
    assert_eq!(mw().await, None);
    // number as a string from the input
    edit(serde_json::json!({ "molecular_weight": "58.08" })).await.unwrap();
    assert_eq!(mw().await, Some(58.08));
    // still validated
    assert!(edit(serde_json::json!({ "molecular_weight": -1 })).await.is_err());
}

// ==================== USED-UP BOTTLES OF A BATCH THAT IS STILL IN USE ====================

async fn body(resp: actix_web::HttpResponse) -> serde_json::Value {
    let bytes = actix_web::body::to_bytes(resp.into_body()).await.unwrap();
    serde_json::from_slice::<serde_json::Value>(&bytes).unwrap()["data"].clone()
}

async fn mark_empty(state: &web::Data<Arc<AppState>>, id: &str) -> crate::error::ApiResult<serde_json::Value> {
    let resp = crate::container_handlers::empty_container(
        state.clone(), web::Path::from(id.to_string()),
        web::Json(serde_json::from_value(serde_json::json!({ "source": "scan" })).unwrap()),
        request_as("u-admin", UserRole::Admin),
    ).await?;
    Ok(body(resp).await)
}

async fn report(state: &web::Data<Arc<AppState>>, req: serde_json::Value) -> serde_json::Value {
    let r = crate::report_handlers::generate_report(
        state.clone(), web::Json(serde_json::from_value(req).unwrap()), TestRequest::default().to_http_request(),
    ).await.unwrap();
    body(r).await
}

/// b: 303 g in c1 (3 g left of 100, shelf pa), c2 (100, shelf pb), c3 (100, no shelf), c4 (100, no shelf)
async fn half_used_batch(pool: &SqlitePool) {
    add_two_rooms(pool).await;
    add_batch(pool, "b", 303.0).await;
    sqlx::query("UPDATE batches SET original_quantity = 400 WHERE id = 'b'").execute(pool).await.unwrap();
    add_bottles(pool, "b", &[(3.0, 100.0, true), (100.0, 100.0, false), (100.0, 100.0, false), (100.0, 100.0, false)]).await;
    place(pool, "b-c1", "pa").await;
    place(pool, "b-c2", "pb").await;
    crate::container_handlers::sync_batch_location(pool, "b").await.unwrap();
}

#[actix_rt::test]
async fn bottle_is_empty_writes_off_the_remainder() {
    let state = setup().await;
    let pool = &state.db_pool;
    half_used_batch(pool).await;
    let loc = || async { sqlx::query_scalar::<_, Option<String>>("SELECT location FROM batches WHERE id = 'b'").fetch_one(pool).await.unwrap().unwrap_or_default() };
    assert!(loc().await.contains("Lab A"));

    let r = mark_empty(&state, "b-c1").await.unwrap();
    assert_eq!((r["written_off"].as_f64(), r["batch_remaining"].as_f64()), (Some(3.0), Some(300.0)));
    assert_eq!(r["batch_status"], "available");
    assert!(!loc().await.contains("Lab A") && loc().await.contains("Lab B"), "{}", loc().await);

    let (purpose, used): (String, f64) = sqlx::query_as("SELECT purpose, quantity_used FROM usage_logs WHERE batch_id = 'b'").fetch_one(pool).await.unwrap();
    assert_eq!((purpose.as_str(), used), (crate::consumption::BOTTLE_EMPTY_PURPOSE, 3.0));
    let events: Vec<(String, Option<f64>, String)> = sqlx::query_as("SELECT event_type, quantity, source FROM container_events WHERE container_id = 'b-c1' AND event_type IN ('used', 'emptied')").fetch_all(pool).await.unwrap();
    assert_eq!(events, vec![("emptied".to_string(), Some(3.0), "scan".to_string())]);
    assert!(mark_empty(&state, "b-c1").await.is_err());
}

#[actix_rt::test]
async fn an_empty_bottle_is_a_fact_even_when_expired_or_reserved() {
    let state = setup().await;
    let pool = &state.db_pool;
    add_batch(pool, "b", 10.0).await;
    add_bottles(pool, "b", &[(4.0, 10.0, true), (6.0, 10.0, true)]).await;
    sqlx::query("UPDATE batches SET reserved_quantity = 8, status = 'expired', expiry_date = '2020-01-01T00:00:00+00:00' WHERE id = 'b'").execute(pool).await.unwrap();
    let r = mark_empty(&state, "b-c1").await.unwrap();
    assert_eq!((r["reserved_lost"].as_f64(), r["batch_status"].as_str()), (Some(2.0), Some("expired")));
    let (q, res): (f64, f64) = sqlx::query_as("SELECT quantity, reserved_quantity FROM batches WHERE id = 'b'").fetch_one(pool).await.unwrap();
    assert_eq!((q, res), (6.0, 6.0));
    let r = mark_empty(&state, "b-c2").await.unwrap();
    assert_eq!(r["batch_status"], "depleted");
}

#[actix_rt::test]
async fn reports_count_bottles_in_use_and_empty_ones_apart() {
    let state = setup().await;
    let pool = &state.db_pool;
    half_used_batch(pool).await;
    mark_empty(&state, "b-c1").await.unwrap();
    mark_empty(&state, "b-c3").await.unwrap();
    let r = report(&state, serde_json::json!({ "preset": "all_batches" })).await;
    let row = &r["data"][0];
    let n = |k: &str| row[k].as_i64().unwrap();
    assert_eq!((n("container_count"), n("placed_count"), n("unplaced_count"), n("opened_count"), n("empty_count")), (2, 1, 1, 0, 2));
    let r = report(&state, serde_json::json!({ "preset": "all_batches", "filters": [{ "field": "empty_count", "operator": "gt", "value": 1 }] })).await;
    assert_eq!(r["data"].as_array().unwrap().len(), 1);
}

#[actix_rt::test]
async fn empty_bottles_report_and_disposal() {
    let state = setup().await;
    let pool = &state.db_pool;
    half_used_batch(pool).await;
    mark_empty(&state, "b-c1").await.unwrap();
    // used to the last gram the ordinary way
    let mut tx = pool.begin().await.unwrap();
    let mut req = crate::consumption::ConsumeRequest::new("b", 100.0, Some("u-admin"));
    req.container_id = Some("b-c3");
    crate::consumption::consume_from_batch(&mut tx, req).await.unwrap();
    tx.commit().await.unwrap();

    let list = |params: serde_json::Value| { let state = state.clone(); async move {
        report(&state, serde_json::json!({ "preset": "empty_bottles", "preset_params": params })).await
    }};
    let r = list(serde_json::json!({})).await;
    assert_eq!(r["pagination"]["total"], 2);
    let rows = r["data"].as_array().unwrap();
    let c1 = rows.iter().find(|x| x["id"] == "b-c1").unwrap();
    assert_eq!((c1["written_off"].as_f64(), c1["batch_status"].as_str(), c1["batch_quantity"].as_f64()), (Some(3.0), Some("available"), Some(200.0)));
    assert!(c1["location"].as_str().unwrap().contains("Lab A"));
    assert!(rows.iter().find(|x| x["id"] == "b-c3").unwrap()["written_off"].is_null());

    let r = crate::container_handlers::dispose_containers_bulk(
        state.clone(),
        web::Json(serde_json::from_value(serde_json::json!({ "container_ids": ["b-c1", "b-c1", "b-c2", "nope"] })).unwrap()),
        request_as("u-admin", UserRole::Admin),
    ).await.unwrap();
    let r = body(r).await;
    assert_eq!((r["disposed"].as_i64(), r["skipped"].as_i64()), (Some(1), Some(3)));
    let dispose = |id: &'static str| crate::container_handlers::dispose_container(state.clone(), web::Path::from(id.to_string()), request_as("u-admin", UserRole::Admin));
    assert!(dispose("b-c1").await.is_err(), "twice");
    assert!(dispose("b-c2").await.is_err(), "still full");

    let r = list(serde_json::json!({ "state": "disposed" })).await;
    assert_eq!((r["pagination"]["total"].as_i64(), r["data"][0]["id"].as_str()), (Some(1), Some("b-c1")));
    assert!(r["data"][0]["location"].as_str().unwrap().contains("Lab A"), "last shelf is kept");
    assert_eq!(list(serde_json::json!({ "state": "all" })).await["pagination"]["total"], 2);
    assert_eq!(list(serde_json::json!({ "state": "all", "from": "2099-01-01T00:00:00Z" })).await["pagination"]["total"], 0);
    assert_eq!(list(serde_json::json!({ "state": "all", "from": "2020-01-01T00:00:00+04:00", "to": "2099-01-01T00:00:00Z" })).await["pagination"]["total"], 2);
    for f in ["csv", "xlsx"] {
        let resp = crate::report_handlers::export_report(
            state.clone(), web::Json(serde_json::from_value(serde_json::json!({ "preset": "empty_bottles", "format": f })).unwrap()),
            TestRequest::default().to_http_request(),
        ).await.unwrap();
        assert!(actix_web::body::to_bytes(resp.into_body()).await.unwrap().len() > 100);
    }

    // the archive must not bring thrown-away bottles back
    crate::soft_delete::delete_reagent(pool, "r1", "u-admin").await.unwrap();
    crate::soft_delete::restore_reagent(pool, "r1", "u-admin").await.unwrap();
    let st: Vec<(String,)> = sqlx::query_as("SELECT status FROM batch_containers WHERE batch_id = 'b' ORDER BY sequence_number").fetch_all(pool).await.unwrap();
    assert_eq!(st.iter().map(|x| x.0.as_str()).collect::<Vec<_>>(), vec!["disposed", "full", "empty", "full"]);
}

#[actix_rt::test]
async fn old_batch_locations_are_repaired_once() {
    let state = setup().await;
    let pool = &state.db_pool;
    half_used_batch(pool).await;
    // the state older versions left behind
    sqlx::query("UPDATE batch_containers SET quantity = 0, status = 'empty' WHERE id = 'b-c1'").execute(pool).await.unwrap();
    assert_eq!(crate::container_handlers::repair_batch_locations(pool).await.unwrap(), 1);
    assert_eq!(crate::container_handlers::repair_batch_locations(pool).await.unwrap(), 0);
    let loc: String = sqlx::query_scalar("SELECT location FROM batches WHERE id = 'b'").fetch_one(pool).await.unwrap();
    assert!(loc.contains("Lab B") && !loc.contains("Lab A"));
}
