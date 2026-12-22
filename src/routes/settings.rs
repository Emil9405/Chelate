// src/routes/settings.rs
//! Switches for the whole installation.

use actix_web::web;
use crate::app_settings;

pub fn configure(cfg: &mut web::ServiceConfig) {
    cfg.service(
        web::resource("/settings")
            .route(web::get().to(app_settings::get_settings))
            .route(web::put().to(app_settings::put_settings)),
    );
}
