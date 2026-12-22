// src/app_settings.rs
//! Switches for the whole installation, changed by an administrator at run time.
//!
//! One row per switch; a missing row means the default, so a new switch needs no
//! data migration.

use actix_web::{web, HttpRequest, HttpResponse};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use std::sync::Arc;

use crate::audit::{self, ChangeSet};
use crate::auth;
use crate::error::{ApiError, ApiResult};
use crate::handlers::ApiResponse;
use crate::AppState;

/// Demo: reading a manufacturer's label from a photo while receiving goods
const LABEL_PHOTO: &str = "label_photo_demo";

pub async fn run_migrations(pool: &SqlitePool) -> ApiResult<()> {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS app_settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_by TEXT,
            updated_at DATETIME NOT NULL
        )",
    )
    .execute(pool)
    .await?;
    Ok(())
}

async fn get_bool(pool: &SqlitePool, key: &str, default: bool) -> ApiResult<bool> {
    let v: Option<String> = sqlx::query_scalar("SELECT value FROM app_settings WHERE key = ?")
        .bind(key)
        .fetch_optional(pool)
        .await?;
    Ok(v.map(|v| v == "true").unwrap_or(default))
}

async fn set_bool(pool: &SqlitePool, key: &str, value: bool, user_id: &str) -> ApiResult<()> {
    sqlx::query(
        "INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, \
         updated_at = excluded.updated_at",
    )
    .bind(key)
    .bind(if value { "true" } else { "false" })
    .bind(user_id)
    .bind(Utc::now())
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn label_photo_enabled(pool: &SqlitePool) -> ApiResult<bool> {
    get_bool(pool, LABEL_PHOTO, true).await
}

#[derive(Debug, Serialize)]
pub struct Settings {
    pub label_photo_demo: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SettingsPatch {
    pub label_photo_demo: bool,
}

/// GET /settings: any signed-in user, the interface needs it to show or hide features
pub async fn get_settings(app_state: web::Data<Arc<AppState>>) -> ApiResult<HttpResponse> {
    let label_photo_demo = label_photo_enabled(&app_state.db_pool).await?;
    Ok(HttpResponse::Ok().json(ApiResponse::success(Settings { label_photo_demo })))
}

/// PUT /settings: administrators only
pub async fn put_settings(
    app_state: web::Data<Arc<AppState>>,
    body: web::Json<SettingsPatch>,
    http_request: HttpRequest,
) -> ApiResult<HttpResponse> {
    let claims = auth::get_current_user(&http_request)?;
    if !claims.role.can_manage_users() {
        return Err(ApiError::Forbidden("Only an administrator can change system settings".to_string()));
    }
    let pool = &app_state.db_pool;
    let before = label_photo_enabled(pool).await?;
    set_bool(pool, LABEL_PHOTO, body.label_photo_demo, &claims.sub).await?;
    if before != body.label_photo_demo {
        let word = if body.label_photo_demo { "on" } else { "off" };
        audit::audit_with_changes(
            pool, &claims.sub, "update", "settings", LABEL_PHOTO,
            &format!("Label photo reading (demo) switched {}", word),
            &ChangeSet::new(), &http_request,
        )
        .await;
    }
    Ok(HttpResponse::Ok().json(ApiResponse::success(Settings { label_photo_demo: body.label_photo_demo })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn on_by_default_and_remembers_the_switch() {
        let pool = sqlx::sqlite::SqlitePoolOptions::new().max_connections(1).connect("sqlite::memory:").await.unwrap();
        run_migrations(&pool).await.unwrap();
        run_migrations(&pool).await.unwrap();
        assert!(label_photo_enabled(&pool).await.unwrap());
        set_bool(&pool, LABEL_PHOTO, false, "admin").await.unwrap();
        assert!(!label_photo_enabled(&pool).await.unwrap());
        set_bool(&pool, LABEL_PHOTO, true, "admin").await.unwrap();
        assert!(label_photo_enabled(&pool).await.unwrap());
    }
}
