// src/container_handlers.rs
//! Handlers for batch containers — physical jars/bottles
//!
//! Endpoints:
//!   GET    /api/batches/{batch_id}/containers              — list containers for batch
//!   POST   /api/batches/{batch_id}/containers              — create single container
//!   POST   /api/batches/{batch_id}/containers/split        — auto-split batch by pack_size
//!   POST   /api/containers/{container_id}/place            — place container at position
//!   PUT    /api/containers/{container_id}/move              — move container to new position
//!   DELETE /api/containers/{container_id}/unplace           — remove from position (back to unplaced)
//!   POST   /api/containers/{container_id}/use               — dispense from container
//!   DELETE /api/containers/{container_id}                   — dispose of empty container

use actix_web::{web, HttpResponse, HttpRequest};
use std::sync::Arc;
use crate::AppState;
use crate::models::*;
use crate::error::{ApiError, ApiResult};
use crate::handlers::ApiResponse;
use crate::auth::get_current_user;
use chrono::Utc;
use uuid::Uuid;
use validator::Validate;
use serde::{Serialize, Deserialize};
use log::info;

// ==================== SQL FRAGMENTS ====================

/// SELECT for ContainerWithLocation: LEFT JOIN to get placement + location
const CONTAINER_WITH_LOCATION_SELECT: &str = r#"
    SELECT
        bc.id,
        bc.batch_id,
        bc.sequence_number,
        bc.quantity,
        bc.original_quantity,
        bc.is_opened,
        bc.opened_at,
        bc.opened_by,
        bc.status as container_status,
        bc.notes as container_notes,
        bc.created_at as container_created_at,
        bc.updated_at as container_updated_at,
        bp.id as placement_id,
        bp.position_id,
        sp.name as position_name,
        sp.position_label,
        sz.id as zone_id,
        sz.name as zone_name,
        sz.zone_type,
        rm.id as room_id,
        rm.name as room_name,
        rm.color as room_color
    FROM batch_containers bc
    LEFT JOIN batch_placements bp ON bp.container_id = bc.id
    LEFT JOIN storage_positions sp ON bp.position_id = sp.id
    LEFT JOIN storage_zones sz ON sp.zone_id = sz.id
    LEFT JOIN rooms rm ON sz.room_id = rm.id
"#;

// ==================== HELPERS ====================

/// Fetch batch or 404
async fn get_batch_or_404(pool: &sqlx::SqlitePool, batch_id: &str) -> ApiResult<Batch> {
    sqlx::query_as::<_, Batch>(
        "SELECT * FROM batches WHERE id = ? AND deleted_at IS NULL"
    )
    .bind(batch_id)
    .fetch_one(pool)
    .await
    .map_err(|_| ApiError::batch_not_found(batch_id))
}

/// Fetch container or 404
async fn get_container_or_404(pool: &sqlx::SqlitePool, container_id: &str) -> ApiResult<BatchContainer> {
    sqlx::query_as::<_, BatchContainer>(
        "SELECT * FROM batch_containers WHERE id = ?"
    )
    .bind(container_id)
    .fetch_one(pool)
    .await
    .map_err(|_| ApiError::not_found("Container"))
}

/// Validate position exists
async fn validate_position(pool: &sqlx::SqlitePool, position_id: &str) -> ApiResult<StoragePosition> {
    sqlx::query_as::<_, StoragePosition>(
        "SELECT * FROM storage_positions WHERE id = ?"
    )
    .bind(position_id)
    .fetch_one(pool)
    .await
    .map_err(|_| ApiError::not_found("Storage position"))
}

use crate::consumption::compute_container_status;

/// Get next sequence number for batch
async fn next_sequence(pool: &sqlx::SqlitePool, batch_id: &str) -> ApiResult<i64> {
    let result: (i64,) = sqlx::query_as(
        "SELECT COALESCE(MAX(sequence_number), 0) FROM batch_containers WHERE batch_id = ?"
    )
    .bind(batch_id)
    .fetch_one(pool)
    .await?;
    Ok(result.0 + 1)
}

/// Bottles of a batch: `empty_count` apart, everything else counts bottles in use
async fn get_container_stats(pool: &sqlx::SqlitePool, batch_id: &str) -> ApiResult<ContainerStats> {
    #[derive(sqlx::FromRow)]
    struct RawStats {
        container_count: i64,
        opened_count: i64,
        empty_count: i64,
        placed_count: i64,
    }

    let stats: RawStats = sqlx::query_as(
        r#"SELECT
            COALESCE(SUM(bc.status != 'empty'), 0) as container_count,
            COALESCE(SUM(bc.status != 'empty' AND bc.is_opened = 1), 0) as opened_count,
            COALESCE(SUM(bc.status = 'empty'), 0) as empty_count,
            COALESCE(SUM(bc.status != 'empty' AND bp.id IS NOT NULL), 0) as placed_count
        FROM batch_containers bc
        LEFT JOIN batch_placements bp ON bp.container_id = bc.id
        WHERE bc.batch_id = ? AND bc.status != 'disposed'"#
    )
    .bind(batch_id)
    .fetch_one(pool)
    .await?;

    Ok(ContainerStats {
        container_count: stats.container_count,
        opened_count: stats.opened_count,
        sealed_count: stats.container_count - stats.opened_count,
        placed_count: stats.placed_count,
        unplaced_count: stats.container_count - stats.placed_count,
        empty_count: stats.empty_count,
    })
}

// ==================== SYNC LEGACY LOCATION FIELD ====================

/// Update batches.location from actual placements (room → zone → position)
pub(crate) async fn sync_batch_location(pool: &sqlx::SqlitePool, batch_id: &str) -> ApiResult<()> {
    sync_batch_location_on(&mut *pool.acquire().await?, batch_id).await
}

/// One-time repair at startup: `batches.location` still named the shelf of bottles that were
/// used up before write-offs kept it in step. Only batches with such a bottle are touched.
pub async fn repair_batch_locations(pool: &sqlx::SqlitePool) -> ApiResult<u64> {
    let ids: Vec<(String, Option<String>)> = sqlx::query_as(
        "SELECT DISTINCT b.id, b.location FROM batches b \
         JOIN batch_containers bc ON bc.batch_id = b.id AND bc.status = 'empty' \
         JOIN batch_placements bp ON bp.container_id = bc.id \
         WHERE b.deleted_at IS NULL AND b.location IS NOT NULL"
    )
    .fetch_all(pool)
    .await?;
    let mut changed = 0;
    for (id, before) in ids {
        let mut tx = pool.begin().await?;
        sync_batch_location_on(&mut tx, &id).await?;
        let after: Option<String> = sqlx::query_scalar("SELECT location FROM batches WHERE id = ?")
            .bind(&id).fetch_one(&mut *tx).await?;
        // unchanged: leave updated_at alone
        if after == before { tx.rollback().await?; } else { tx.commit().await?; changed += 1; }
    }
    Ok(changed)
}

pub(crate) async fn sync_batch_location_on(conn: &mut sqlx::SqliteConnection, batch_id: &str) -> ApiResult<()> {
    let result: Option<(String,)> = sqlx::query_as(
        r#"SELECT GROUP_CONCAT(DISTINCT r.name || ' / ' || sz.name || ' / ' || sp.name)
        FROM batch_containers bc
        JOIN batch_placements bp ON bp.container_id = bc.id
        JOIN storage_positions sp ON sp.id = bp.position_id
        JOIN storage_zones sz ON sz.id = sp.zone_id
        JOIN rooms r ON r.id = sz.room_id
        WHERE bc.batch_id = ? AND bc.status NOT IN ('disposed', 'empty')"#
    )
    .bind(batch_id)
    .fetch_optional(&mut *conn)
    .await?;

    let location = result.and_then(|r| if r.0.is_empty() { None } else { Some(r.0) });
    sqlx::query("UPDATE batches SET location = ?, updated_at = datetime('now') WHERE id = ?")
        .bind(&location)
        .bind(batch_id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

// ==================== RESPONSE ====================

#[derive(Debug, Serialize)]
pub struct BatchContainersResponse {
    pub batch_id: String,
    pub batch_quantity: f64,
    pub unit: String,
    pub pack_size: Option<f64>,
    pub stats: ContainerStats,
    pub containers: Vec<ContainerWithLocation>,
}
// ==================== REQUESTS ====================
#[derive(Debug, Deserialize)]
    pub struct BulkPlaceRequest {
    pub container_ids: Vec<String>,
    pub position_id: String,
}
#[derive(Debug, Deserialize)]
pub struct BulkMoveRequest {
    pub container_ids: Vec<String>,
    pub new_position_id: String,
}
// ==================== LIST CONTAINERS FOR BATCH ====================

pub async fn get_batch_containers(
    app_state: web::Data<Arc<AppState>>,
    path: web::Path<String>,
) -> ApiResult<HttpResponse> {
    let batch_id = path.into_inner();
    let batch = get_batch_or_404(&app_state.db_pool, &batch_id).await?;

    let sql = format!(
        "{} WHERE bc.batch_id = ? ORDER BY bc.sequence_number",
        CONTAINER_WITH_LOCATION_SELECT
    );
    let containers: Vec<ContainerWithLocation> = sqlx::query_as(&sql)
        .bind(&batch_id)
        .fetch_all(&app_state.db_pool)
        .await?;

    let stats = get_container_stats(&app_state.db_pool, &batch_id).await?;

    Ok(HttpResponse::Ok().json(ApiResponse::success(BatchContainersResponse {
        batch_id: batch.id,
        batch_quantity: batch.quantity,
        unit: batch.unit,
        pack_size: batch.pack_size,
        stats,
        containers,
    })))
}

// ==================== CREATE SINGLE CONTAINER ====================

pub async fn create_container(
    app_state: web::Data<Arc<AppState>>,
    path: web::Path<String>,
    request: web::Json<CreateContainerRequest>,
    http_request: HttpRequest,
) -> ApiResult<HttpResponse> {
    request.validate()?;
    let batch_id = path.into_inner();
    let _claims = get_current_user(&http_request)?;
    let batch = get_batch_or_404(&app_state.db_pool, &batch_id).await?;
    let now = Utc::now();

    // Check: sum of container quantities must not exceed batch quantity
    let existing_sum: (f64,) = sqlx::query_as(
        "SELECT COALESCE(SUM(quantity), 0.0) FROM batch_containers WHERE batch_id = ?"
    )
    .bind(&batch_id)
    .fetch_one(&app_state.db_pool)
    .await?;

    if existing_sum.0 + request.quantity > batch.quantity + 0.001 {
        return Err(ApiError::bad_request(&format!(
            "Cannot create container with {:.2} {}. Already in containers: {:.2}, batch total: {:.2}",
            request.quantity, batch.unit, existing_sum.0, batch.quantity
        )));
    }

    let seq = next_sequence(&app_state.db_pool, &batch_id).await?;
    let id = Uuid::new_v4().to_string();

    // If batch has pack_size and container qty < pack_size, it's already opened
    let orig_qty = batch.pack_size.unwrap_or(request.quantity).max(request.quantity);
    let is_partial = request.quantity < orig_qty - 0.001;
    let status = compute_container_status(request.quantity, orig_qty);
    let is_opened: i32 = if is_partial { 1 } else { 0 };

    sqlx::query(
        r#"INSERT INTO batch_containers
            (id, batch_id, sequence_number, quantity, original_quantity, is_opened, status, notes, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"#
    )
    .bind(&id)
    .bind(&batch_id)
    .bind(seq)
    .bind(request.quantity)
    .bind(orig_qty)
    .bind(is_opened)
    .bind(status)
    .bind(&request.notes)
    .bind(&now)
    .bind(&now)
    .execute(&app_state.db_pool)
    .await?;

    let sql = format!("{} WHERE bc.id = ?", CONTAINER_WITH_LOCATION_SELECT);
    let created: ContainerWithLocation = sqlx::query_as(&sql)
        .bind(&id)
        .fetch_one(&app_state.db_pool)
        .await?;

    info!("📦 Container #{} created for batch {} ({:.2} {})", seq, batch.batch_number, request.quantity, batch.unit);

    Ok(HttpResponse::Created().json(ApiResponse::success(created)))
}

// ==================== SPLIT BATCH INTO CONTAINERS ====================

pub async fn split_batch_into_containers(
    app_state: web::Data<Arc<AppState>>,
    path: web::Path<String>,
    request: web::Json<SplitBatchRequest>,
    http_request: HttpRequest,
) -> ApiResult<HttpResponse> {
    request.validate()?;
    let batch_id = path.into_inner();
    let _claims = get_current_user(&http_request)?;
    let batch = get_batch_or_404(&app_state.db_pool, &batch_id).await?;
    let now = Utc::now();

    // Check: no existing containers (split is a one-time operation)
    let existing_count: (i64,) = sqlx::query_as(
        "SELECT COUNT(*) FROM batch_containers WHERE batch_id = ?"
    )
    .bind(&batch_id)
    .fetch_one(&app_state.db_pool)
    .await?;

    if existing_count.0 > 0 {
        return Err(ApiError::bad_request(
            "Batch already has containers. Use create_container to add more, or delete existing ones first."
        ));
    }

    let pack_size = request.pack_size;
    let total = batch.quantity;
    // 1.1 / 0.1 is 11.000000000000002: without the tolerance that is a 12th, empty bottle
    let n_units = if total > 0.0 { ((total / pack_size - 1e-9).ceil() as i64).max(1) } else { 0 };

    if n_units > 1000 {
        return Err(ApiError::bad_request(
            "Split would create more than 1000 containers. Check pack_size value."
        ));
    }

    let mut tx = app_state.db_pool.begin().await?;
    let mut created_ids: Vec<String> = Vec::with_capacity(n_units as usize);

    let mut remaining = total;
    for seq in 1..=n_units {
        let qty = if remaining >= pack_size {
            pack_size
        } else {
            remaining // last container gets the remainder
        };
        remaining -= qty;

        // If container has less than pack_size, it's already been opened/used
        let is_partial = qty < pack_size - 0.001;
        let orig_qty = if is_partial { pack_size } else { qty };
        let status = compute_container_status(qty, orig_qty);
        let is_opened: i32 = if is_partial { 1 } else { 0 };

        let id = Uuid::new_v4().to_string();
        sqlx::query(
            r#"INSERT INTO batch_containers
                (id, batch_id, sequence_number, quantity, original_quantity, is_opened, status, notes, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)"#
        )
        .bind(&id)
        .bind(&batch_id)
        .bind(seq)
        .bind(qty)
        .bind(orig_qty)
        .bind(is_opened)
        .bind(status)
        .bind(&now)
        .bind(&now)
        .execute(&mut *tx)
        .await?;

        created_ids.push(id);
    }

    // Update batch pack_size if it wasn't set
    if batch.pack_size.is_none() {
        sqlx::query("UPDATE batches SET pack_size = ?, updated_at = ? WHERE id = ?")
            .bind(pack_size)
            .bind(&now)
            .bind(&batch_id)
            .execute(&mut *tx)
            .await?;
    }

    tx.commit().await?;

    info!(
        "📦 Batch {} split into {} containers (pack_size={:.2} {})",
        batch.batch_number, n_units, pack_size, batch.unit
    );

    // Return full list
    let sql = format!(
        "{} WHERE bc.batch_id = ? ORDER BY bc.sequence_number",
        CONTAINER_WITH_LOCATION_SELECT
    );
    let containers: Vec<ContainerWithLocation> = sqlx::query_as(&sql)
        .bind(&batch_id)
        .fetch_all(&app_state.db_pool)
        .await?;

    let stats = get_container_stats(&app_state.db_pool, &batch_id).await?;

    Ok(HttpResponse::Created().json(ApiResponse::success_with_message(
        BatchContainersResponse {
            batch_id: batch.id,
            batch_quantity: batch.quantity,
            unit: batch.unit,
            pack_size: Some(pack_size),
            stats,
            containers,
        },
        format!("Batch split into {} containers", n_units),
    )))
}

// ==================== PLACE CONTAINER AT POSITION ====================

pub async fn place_container(
    app_state: web::Data<Arc<AppState>>,
    path: web::Path<String>,
    request: web::Json<PlaceContainerRequest>,
    http_request: HttpRequest,
) -> ApiResult<HttpResponse> {
    let container_id = path.into_inner();
    let claims = get_current_user(&http_request)?;

    let container = get_container_or_404(&app_state.db_pool, &container_id).await?;
    let position = validate_position(&app_state.db_pool, &request.position_id).await?;

    let mut tx = app_state.db_pool.begin().await?;
    // Check: container not already placed
    let existing: Option<(String,)> = sqlx::query_as(
        "SELECT id FROM batch_placements WHERE container_id = ?"
    )
    .bind(&container_id)
    .fetch_optional(&mut *tx)
    .await?;

    if existing.is_some() {
        return Err(ApiError::bad_request(
            "Container is already placed. Use move to change position, or unplace first."
        ));
    }

    let source = crate::container_history::client_source(request.source.as_deref());
    crate::container_history::change_placement(
        &mut tx, &container_id, Some(&request.position_id), Some(&claims.sub),
        source, None, request.notes.as_deref(),
    ).await?;
    tx.commit().await?;

    crate::audit::audit(
        &app_state.db_pool, &claims.sub, "place_container", "container", &container_id,
        &format!("Container #{} placed at {}", container.sequence_number, position.name),
        &http_request,
    ).await;

    let sql = format!("{} WHERE bc.id = ?", CONTAINER_WITH_LOCATION_SELECT);
    let result: ContainerWithLocation = sqlx::query_as(&sql)
        .bind(&container_id)
        .fetch_one(&app_state.db_pool)
        .await?;

    info!("📍 Container #{} placed at {}", container.sequence_number, position.name);
    let _ = sync_batch_location(&app_state.db_pool, &container.batch_id).await;

    Ok(HttpResponse::Ok().json(ApiResponse::success(result)))
}

 //==================== BULK PLACE & MOVE CONTAINERS ====================

pub async fn place_containers_bulk(
    app_state: web::Data<Arc<AppState>>,
    request: web::Json<BulkPlaceRequest>,
    http_request: HttpRequest,
) -> ApiResult<HttpResponse> {
    let claims = get_current_user(&http_request)?;
    let position = validate_position(&app_state.db_pool, &request.position_id).await?;
    let mut tx = app_state.db_pool.begin().await?;
    let mut placed = 0i64;

    for cid in &request.container_ids {
        // Skip already placed
        let existing: Option<(String,)> = sqlx::query_as(
            "SELECT id FROM batch_placements WHERE container_id = ?"
        ).bind(cid).fetch_optional(&mut *tx).await?;

        if existing.is_some() { continue; }

        crate::container_history::change_placement(
            &mut tx, cid, Some(&request.position_id), Some(&claims.sub),
            crate::container_history::source::BULK, None, None,
        ).await?;
        placed += 1;
    }

    tx.commit().await?;
    info!("📍 Bulk placed {} containers at position {}", placed, request.position_id);
    if placed > 0 {
        crate::audit::audit(
            &app_state.db_pool, &claims.sub, "place_container", "container", &request.position_id,
            &format!("{} containers placed at {}", placed, position.name), &http_request,
        ).await;
    }

    // Sync location for affected batches
    if let Some(cid) = request.container_ids.first() {
        if let Ok(c) = get_container_or_404(&app_state.db_pool, cid).await {
            let _ = sync_batch_location(&app_state.db_pool, &c.batch_id).await;
        }
    }

    Ok(HttpResponse::Ok().json(ApiResponse::success_with_message(
        serde_json::json!({ "placed": placed }),
        format!("Placed {} containers", placed),
    )))
}

pub async fn move_containers_bulk(
    app_state: web::Data<Arc<AppState>>,
    request: web::Json<BulkMoveRequest>,
    http_request: HttpRequest,
) -> ApiResult<HttpResponse> {
    let claims = get_current_user(&http_request)?;
    let position = validate_position(&app_state.db_pool, &request.new_position_id).await?;
    let mut tx = app_state.db_pool.begin().await?;
    let mut moved = 0i64;

    for cid in &request.container_ids {
        // Only placed containers move (unplaced ones need "place")
        let placed: Option<(String,)> = sqlx::query_as(
            "SELECT id FROM batch_placements WHERE container_id = ?"
        ).bind(cid).fetch_optional(&mut *tx).await?;
        if placed.is_none() { continue; }

        let change = crate::container_history::change_placement(
            &mut tx, cid, Some(&request.new_position_id), Some(&claims.sub),
            crate::container_history::source::BULK, None, None,
        ).await?;
        if change.changed() { moved += 1; }
    }

    tx.commit().await?;
    info!("📍 Bulk moved {} containers to position {}", moved, request.new_position_id);
    if moved > 0 {
        crate::audit::audit(
            &app_state.db_pool, &claims.sub, "move_container", "container", &request.new_position_id,
            &format!("{} containers moved to {}", moved, position.name), &http_request,
        ).await;
    }

    // Sync location for affected batches
    if let Some(cid) = request.container_ids.first() {
        if let Ok(c) = get_container_or_404(&app_state.db_pool, cid).await {
            let _ = sync_batch_location(&app_state.db_pool, &c.batch_id).await;
        }
    }

    Ok(HttpResponse::Ok().json(ApiResponse::success_with_message(
        serde_json::json!({ "moved": moved }),
        format!("Moved {} containers", moved),
    )))
}

// ==================== MOVE CONTAINER ====================

pub async fn move_container(
    app_state: web::Data<Arc<AppState>>,
    path: web::Path<String>,
    request: web::Json<MoveContainerRequest>,
    http_request: HttpRequest,
) -> ApiResult<HttpResponse> {
    let container_id = path.into_inner();
    let claims = get_current_user(&http_request)?;

    let container = get_container_or_404(&app_state.db_pool, &container_id).await?;
    let new_position = validate_position(&app_state.db_pool, &request.new_position_id).await?;

    let mut tx = app_state.db_pool.begin().await?;
    // Find existing placement
    let _placement: BatchPlacement = sqlx::query_as(
        "SELECT * FROM batch_placements WHERE container_id = ?"
    )
    .bind(&container_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(|_| ApiError::bad_request("Container is not placed anywhere. Use place first."))?;

    let source = crate::container_history::client_source(request.source.as_deref());
    let change = crate::container_history::change_placement(
        &mut tx, &container_id, Some(&request.new_position_id), Some(&claims.sub),
        source, None, None,
    ).await?;
    tx.commit().await?;

    if change.changed() {
        crate::audit::audit(
            &app_state.db_pool, &claims.sub, "move_container", "container", &container_id,
            &format!("Container #{} moved to {}", container.sequence_number, new_position.name),
            &http_request,
        ).await;
    }

    let sql = format!("{} WHERE bc.id = ?", CONTAINER_WITH_LOCATION_SELECT);
    let result: ContainerWithLocation = sqlx::query_as(&sql)
        .bind(&container_id)
        .fetch_one(&app_state.db_pool)
        .await?;

    info!(
        "📍 Container #{} moved to {}",
        container.sequence_number, new_position.name
    );
    let _ = sync_batch_location(&app_state.db_pool, &container.batch_id).await;

    Ok(HttpResponse::Ok().json(ApiResponse::success_with_message(
        result,
        format!("Container moved to {}", new_position.name),
    )))
}

// ==================== UNPLACE CONTAINER ====================

pub async fn unplace_container(
    app_state: web::Data<Arc<AppState>>,
    path: web::Path<String>,
    http_request: HttpRequest,
) -> ApiResult<HttpResponse> {
    let container_id = path.into_inner();
    let claims = get_current_user(&http_request)?;

    // Get batch_id before removing placement
    let container = get_container_or_404(&app_state.db_pool, &container_id).await?;

    let mut tx = app_state.db_pool.begin().await?;
    let change = crate::container_history::change_placement(
        &mut tx, &container_id, None, Some(&claims.sub),
        crate::container_history::source::WEB, None, None,
    ).await?;
    if !change.changed() {
        return Err(ApiError::bad_request("Container is not placed anywhere."));
    }
    tx.commit().await?;
    crate::audit::audit(
        &app_state.db_pool, &claims.sub, "unplace_container", "container", &container_id,
        &format!("Container #{} removed from its position", container.sequence_number),
        &http_request,
    ).await;

    info!("📍 Container {} unplaced", container_id);
    let _ = sync_batch_location(&app_state.db_pool, &container.batch_id).await;

    Ok(HttpResponse::Ok().json(ApiResponse::<()>::success_with_message(
        (),
        "Container removed from position".to_string(),
    )))
}

// ==================== BOTTLE HISTORY ====================

/// GET /api/v1/containers/{id}/history — newest first
pub async fn get_container_history(
    app_state: web::Data<Arc<AppState>>,
    path: web::Path<String>,
) -> ApiResult<HttpResponse> {
    let container_id = path.into_inner();
    get_container_or_404(&app_state.db_pool, &container_id).await?;
    let rows = crate::container_history::container_history(&app_state.db_pool, &container_id, 500).await?;
    Ok(HttpResponse::Ok().json(ApiResponse::success(rows)))
}

// ==================== USE FROM CONTAINER (DISPENSE) ====================

pub async fn use_from_container(
    app_state: web::Data<Arc<AppState>>,
    path: web::Path<String>,
    request: web::Json<UseFromContainerRequest>,
    http_request: HttpRequest,
) -> ApiResult<HttpResponse> {
    request.validate()?;
    let container_id = path.into_inner();
    let claims = get_current_user(&http_request)?;

    let container = get_container_or_404(&app_state.db_pool, &container_id).await?;

    let mut tx = app_state.db_pool.begin().await?;
    let mut req = crate::consumption::ConsumeRequest::new(
        &container.batch_id, request.quantity, Some(&claims.sub),
    );
    req.container_id = Some(&container_id);
    req.purpose = request.purpose.as_deref();
    req.notes = request.notes.as_deref();
    req.allow_expired = request.allow_expired.unwrap_or(false);
    req.expired_reason = request.expired_reason.as_deref();
    req.source = crate::container_history::client_source(request.source.as_deref());
    let result = crate::consumption::consume_from_batch(&mut *tx, req).await?;
    tx.commit().await?;

    crate::audit::audit_with_changes(
        &app_state.db_pool, &claims.sub, "use_reagent", "batch", &result.batch_id,
        &result.describe(None), &result.audit_changes(), &http_request,
    ).await;

    info!("📦 {}", result.describe(None));

    let draw = result.containers.first();

    #[derive(Serialize)]
    struct UseResponse {
        usage_id: String,
        container_id: String,
        quantity_used: f64,
        container_remaining: f64,
        container_status: String,
        is_opened: bool,
        batch_remaining: f64,
        batch_status: String,
        unit: String,
    }

    Ok(HttpResponse::Ok().json(ApiResponse::success_with_message(
        UseResponse {
            usage_id: result.usage_id.clone(),
            container_id: container.id,
            quantity_used: result.quantity_used,
            container_remaining: draw.map(|d| d.quantity_after).unwrap_or(0.0),
            container_status: draw.map(|d| d.status.clone()).unwrap_or_default(),
            is_opened: true,
            batch_remaining: result.batch_quantity_after,
            batch_status: result.status_after.clone(),
            unit: result.unit.clone(),
        },
        format!("Dispensed {} from container #{}", result.quantity_used, container.sequence_number),
    )))
}

// ==================== DISPOSE EMPTY CONTAINER ====================

/// Throws one empty bottle away: off its shelf, journaled, and the batch becomes depleted
/// when nothing is left in it.
async fn dispose_on(conn: &mut sqlx::SqliteConnection, container: &BatchContainer, user_id: &str) -> ApiResult<()> {
    use crate::container_history::{event, record_event, source, NewEvent};
    let now = Utc::now();

    // The write comes first and repeats the checks: nobody can refill or dispose in between
    let done = sqlx::query(
        "UPDATE batch_containers SET status = 'disposed', updated_at = ? \
         WHERE id = ? AND status != 'disposed' AND quantity <= 0.001"
    )
    .bind(now)
    .bind(&container.id)
    .execute(&mut *conn)
    .await?
    .rows_affected();
    if done == 0 {
        return Err(ApiError::bad_request("The bottle was changed meanwhile. Refresh and try again."));
    }

    let from: Option<String> = sqlx::query_scalar("SELECT position_id FROM batch_placements WHERE container_id = ?")
        .bind(&container.id)
        .fetch_optional(&mut *conn)
        .await?;
    sqlx::query("DELETE FROM batch_placements WHERE container_id = ?")
        .bind(&container.id)
        .execute(&mut *conn)
        .await?;
    let mut ev = NewEvent::new(&container.id, event::DISPOSED, source::WEB, Some(user_id));
    ev.from_position = from.as_deref();
    record_event(&mut *conn, &ev).await?;

    let left: f64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(quantity), 0.0) FROM batch_containers WHERE batch_id = ? AND status != 'disposed'"
    )
    .bind(&container.batch_id)
    .fetch_one(&mut *conn)
    .await?;
    if left <= 0.001 {
        sqlx::query(
            "UPDATE batches SET quantity = 0, status = 'depleted', updated_at = ? WHERE id = ? AND status != 'depleted'"
        )
        .bind(now)
        .bind(&container.batch_id)
        .execute(&mut *conn)
        .await?;
    }
    Ok(())
}

pub async fn dispose_container(
    app_state: web::Data<Arc<AppState>>,
    path: web::Path<String>,
    http_request: HttpRequest,
) -> ApiResult<HttpResponse> {
    let container_id = path.into_inner();
    let claims = get_current_user(&http_request)?;
    let container = get_container_or_404(&app_state.db_pool, &container_id).await?;
    if container.status == "disposed" {
        return Err(ApiError::bad_request("This bottle is already disposed"));
    }
    if container.quantity > 0.001 {
        return Err(ApiError::bad_request(&format!(
            "Container still has {:.2} remaining. Use or empty it before disposing.",
            container.quantity
        )));
    }

    let mut tx = app_state.db_pool.begin().await?;
    dispose_on(&mut tx, &container, &claims.sub).await?;
    tx.commit().await?;

    crate::audit::audit(
        &app_state.db_pool, &claims.sub, "dispose_container", "container", &container_id,
        &format!("Empty bottle #{} disposed", container.sequence_number), &http_request,
    ).await;
    info!("🗑️ Container #{} disposed", container.sequence_number);

    Ok(HttpResponse::Ok().json(ApiResponse::<()>::success_with_message(
        (),
        "Empty container disposed".to_string(),
    )))
}

#[derive(Debug, Deserialize)]
pub struct BulkDisposeRequest {
    pub container_ids: Vec<String>,
}

/// POST /containers/dispose-bulk: throws away the empty bottles of the list. Bottles that are
/// not empty or already gone are left as they are and counted as skipped.
pub async fn dispose_containers_bulk(
    app_state: web::Data<Arc<AppState>>,
    request: web::Json<BulkDisposeRequest>,
    http_request: HttpRequest,
) -> ApiResult<HttpResponse> {
    let claims = get_current_user(&http_request)?;
    if request.container_ids.is_empty() || request.container_ids.len() > 1000 {
        return Err(ApiError::bad_request("Select between 1 and 1000 bottles"));
    }
    let mut tx = app_state.db_pool.begin().await?;
    let (mut disposed, mut skipped) = (0i64, 0i64);
    for id in &request.container_ids {
        let c: Option<BatchContainer> = sqlx::query_as(
            "SELECT * FROM batch_containers WHERE id = ? AND status = 'empty' AND quantity <= 0.001"
        )
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?;
        match c {
            Some(c) => { dispose_on(&mut tx, &c, &claims.sub).await?; disposed += 1; }
            None => skipped += 1,
        }
    }
    tx.commit().await?;
    if disposed > 0 {
        crate::audit::audit(
            &app_state.db_pool, &claims.sub, "dispose_container", "container", &request.container_ids[0],
            &format!("{} empty bottles disposed", disposed), &http_request,
        ).await;
    }
    Ok(HttpResponse::Ok().json(ApiResponse::success(
        serde_json::json!({ "disposed": disposed, "skipped": skipped }),
    )))
}

// ==================== BOTTLE IS EMPTY ====================

#[derive(Debug, Deserialize)]
pub struct EmptyContainerRequest {
    /// "scan" when done from the Scan page (bottle history)
    pub source: Option<String>,
}

/// POST /containers/{id}/empty: the bottle is physically empty although the record says
/// something is left. Writes the remainder off as a loss, not as ordinary use.
pub async fn empty_container(
    app_state: web::Data<Arc<AppState>>,
    path: web::Path<String>,
    request: web::Json<EmptyContainerRequest>,
    http_request: HttpRequest,
) -> ApiResult<HttpResponse> {
    let container_id = path.into_inner();
    let claims = get_current_user(&http_request)?;

    let mut tx = app_state.db_pool.begin().await?;
    // Takes the write lock, so the remainder read next cannot change before it is written off
    sqlx::query("UPDATE batch_containers SET updated_at = updated_at WHERE id = ?")
        .bind(&container_id)
        .execute(&mut *tx)
        .await?;
    let container: BatchContainer = sqlx::query_as("SELECT * FROM batch_containers WHERE id = ?")
        .bind(&container_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| ApiError::not_found("Container"))?;
    if container.status == "empty" || container.status == "disposed" {
        return Err(ApiError::bad_request(&format!("This bottle is already {}", container.status)));
    }
    let reserved_before: f64 = sqlx::query_scalar("SELECT COALESCE(reserved_quantity, 0.0) FROM batches WHERE id = ?")
        .bind(&container.batch_id)
        .fetch_one(&mut *tx)
        .await?;

    let mut req = crate::consumption::ConsumeRequest::new(&container.batch_id, container.quantity, Some(&claims.sub));
    req.container_id = Some(&container_id);
    req.purpose = Some(crate::consumption::BOTTLE_EMPTY_PURPOSE);
    req.source = crate::container_history::client_source(request.source.as_deref());
    req.bottle_empty = true;
    let result = crate::consumption::consume_from_batch(&mut tx, req).await?;
    let reserved_after: f64 = sqlx::query_scalar("SELECT COALESCE(reserved_quantity, 0.0) FROM batches WHERE id = ?")
        .bind(&container.batch_id)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;

    crate::audit::audit_with_changes(
        &app_state.db_pool, &claims.sub, "use_reagent", "batch", &result.batch_id,
        &format!("Bottle #{} is empty: {}", container.sequence_number, result.describe(None)),
        &result.audit_changes(), &http_request,
    ).await;

    Ok(HttpResponse::Ok().json(ApiResponse::success(serde_json::json!({
        "container_id": container.id,
        "written_off": result.quantity_used,
        "unit": result.unit,
        "batch_remaining": result.batch_quantity_after,
        "batch_status": result.status_after,
        // Part of the loss that experiments were counting on
        "reserved_lost": ((reserved_before - reserved_after) * 1e6).round() / 1e6,
    }))))
}

// ==================== ROOM INVENTORY (updated for containers) ====================

pub async fn get_room_inventory(
    app_state: web::Data<Arc<AppState>>,
    path: web::Path<String>,
) -> ApiResult<HttpResponse> {
    let room_id = path.into_inner();

    // Validate room exists
    sqlx::query_as::<_, Room>("SELECT * FROM rooms WHERE id = ?")
        .bind(&room_id)
        .fetch_one(&app_state.db_pool)
        .await
        .map_err(|_| ApiError::not_found("Room"))?;

    let inventory: Vec<PositionInventoryItem> = sqlx::query_as(
        r#"SELECT
            bc.id as container_id,
            bc.sequence_number,
            bc.quantity as container_quantity,
            bc.is_opened,
            bc.status as container_status,
            sp.id as position_id,
            sp.name as position_name,
            b.id as batch_id,
            b.batch_number,
            b.lot_number,
            b.unit,
            b.quantity as total_quantity,
            b.expiry_date,
            b.status as batch_status,
            rg.id as reagent_id,
            rg.name as reagent_name,
            rg.formula,
            rg.cas_number,
            rg.hazard_pictograms
        FROM batch_placements bp
        JOIN batch_containers bc ON bp.container_id = bc.id
        JOIN storage_positions sp ON bp.position_id = sp.id
        JOIN storage_zones sz ON sp.zone_id = sz.id
        JOIN batches b ON bc.batch_id = b.id
        JOIN reagents rg ON b.reagent_id = rg.id
        WHERE sz.room_id = ? AND b.deleted_at IS NULL AND bc.status NOT IN ('disposed', 'empty') AND b.status != 'depleted'
        ORDER BY sz.sort_order, sp.sort_order, rg.name, b.batch_number, bc.sequence_number"#
    )
    .bind(&room_id)
    .fetch_all(&app_state.db_pool)
    .await?;

    Ok(HttpResponse::Ok().json(ApiResponse::success(inventory)))
}
