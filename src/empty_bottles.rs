// src/empty_bottles.rs
//! Report of used-up bottles, one row per bottle.
//!
//! A batch can last for years while its bottles are finished one after another, so the
//! Depleted report (whole batches) does not show what has run out. Served through the
//! usual report endpoints as preset `empty_bottles`.

use actix_web::HttpResponse;
use chrono::{DateTime, Utc};
use serde::Serialize;
use sqlx::SqlitePool;

use crate::error::{ApiError, ApiResult};
use crate::handlers::ApiResponse;
use crate::report_handlers::{escape_csv_field, GenerateReportRequest, PaginationInfo};

pub const PRESET: &str = "empty_bottles";
const EXPORT_LIMIT: i64 = 100_000;

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct EmptyBottleRow {
    pub id: String,
    pub batch_id: String,
    pub reagent_id: String,
    pub reagent_name: String,
    pub cas_number: Option<String>,
    pub batch_number: String,
    pub cat_number: Option<String>,
    pub supplier: Option<String>,
    pub sequence_number: i64,
    pub original_quantity: f64,
    pub unit: String,
    /// empty (still in the lab) | disposed
    pub bottle_status: String,
    pub opened_at: Option<DateTime<Utc>>,
    pub emptied_at: Option<DateTime<Utc>>,
    pub emptied_by: Option<String>,
    /// Remainder written off with "Bottle is empty"; NULL when it was used to the end
    pub written_off: Option<f64>,
    pub disposed_at: Option<DateTime<Utc>>,
    /// Shelf the bottle stands on, or stood on before it was thrown away
    pub location: Option<String>,
    pub batch_status: String,
    pub batch_quantity: f64,
}

// Bottles emptied before the journal existed have no event: their last change is used.
// `disposed` covers only bottles that were emptied first. A bottle removed by correcting
// the batch quantity was never used up and does not belong here.
const QUERY: &str = r#"
    WITH bottles AS (
        SELECT
            bc.id, bc.batch_id, b.reagent_id, r.name AS reagent_name, r.cas_number,
            b.batch_number, b.cat_number, b.supplier, bc.sequence_number,
            bc.original_quantity, b.unit, bc.status AS bottle_status, bc.opened_at,
            COALESCE(em.created_at, bc.updated_at) AS emptied_at,
            u.username AS emptied_by,
            em.quantity AS written_off,
            di.created_at AS disposed_at,
            COALESCE(di.from_location, rm.name || ' / ' || sz.name || ' / ' || sp.name) AS location,
            b.status AS batch_status, b.quantity AS batch_quantity
        FROM batch_containers bc
        JOIN batches b ON b.id = bc.batch_id AND b.deleted_at IS NULL
        JOIN reagents r ON r.id = b.reagent_id AND r.deleted_at IS NULL
        LEFT JOIN container_events em ON em.id = (
            SELECT e.id FROM container_events e
            WHERE e.container_id = bc.id AND e.event_type = 'emptied'
            ORDER BY e.created_at DESC LIMIT 1)
        LEFT JOIN container_events di ON bc.status = 'disposed' AND di.id = (
            SELECT e.id FROM container_events e
            WHERE e.container_id = bc.id AND e.event_type = 'disposed'
            ORDER BY e.created_at DESC LIMIT 1)
        LEFT JOIN users u ON u.id = em.user_id
        LEFT JOIN batch_placements bp ON bp.container_id = bc.id
        LEFT JOIN storage_positions sp ON sp.id = bp.position_id
        LEFT JOIN storage_zones sz ON sz.id = sp.zone_id
        LEFT JOIN rooms rm ON rm.id = sz.room_id
        WHERE bc.status = 'empty' OR (bc.status = 'disposed' AND em.id IS NOT NULL)
    )
"#;

/// (SQL condition, bound values)
fn conditions(req: &GenerateReportRequest) -> ApiResult<(String, Vec<String>)> {
    let param = |k: &str| -> Option<String> {
        req.preset_params.as_ref()?.get(k)?.as_str().map(str::trim).filter(|s| !s.is_empty()).map(String::from)
    };
    let mut sql = match param("state").as_deref() {
        Some("disposed") => "bottle_status = 'disposed'",
        Some("all") => "1 = 1",
        _ => "bottle_status = 'empty'",
    }
    .to_string();
    let mut values = Vec::new();
    // Moments, not days: the browser sends midnight in the user's own time zone
    for (key, op) in [("from", ">="), ("to", "<")] {
        if let Some(v) = param(key) {
            let t = DateTime::parse_from_rfc3339(&v)
                .map_err(|_| ApiError::bad_request(&format!("'{}' is not a valid date", key)))?;
            sql.push_str(&format!(" AND julianday(emptied_at) {} julianday(?)", op));
            values.push(t.with_timezone(&Utc).to_rfc3339());
        }
    }
    if let Some(s) = req.search.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let pattern = format!("%{}%", crate::query_builders::utils::escape_like_value(s));
        let cols = ["reagent_name", "batch_number", "cas_number", "cat_number", "supplier", "location"];
        let any: Vec<String> = cols.iter().map(|c| format!("COALESCE({}, '') LIKE ? ESCAPE '\\'", c)).collect();
        sql.push_str(&format!(" AND ({})", any.join(" OR ")));
        values.extend(cols.iter().map(|_| pattern.clone()));
    }
    Ok((sql, values))
}

async fn fetch(pool: &SqlitePool, req: &GenerateReportRequest, limit: i64, offset: i64) -> ApiResult<Vec<EmptyBottleRow>> {
    let (cond, values) = conditions(req)?;
    let sql = format!(
        "{} SELECT * FROM bottles WHERE {} ORDER BY julianday(emptied_at) DESC, reagent_name, sequence_number LIMIT ? OFFSET ?",
        QUERY, cond
    );
    let mut q = sqlx::query_as::<_, EmptyBottleRow>(&sql);
    for v in &values {
        q = q.bind(v);
    }
    Ok(q.bind(limit).bind(offset).fetch_all(pool).await?)
}

pub async fn generate(pool: &SqlitePool, req: &GenerateReportRequest) -> ApiResult<HttpResponse> {
    let page = req.page.unwrap_or(1).max(1);
    let per_page = req.per_page.unwrap_or(50).clamp(1, 500);
    let (cond, values) = conditions(req)?;
    let sql = format!("{} SELECT COUNT(*) FROM bottles WHERE {}", QUERY, cond);
    let mut q = sqlx::query_scalar::<_, i64>(&sql);
    for v in &values {
        q = q.bind(v);
    }
    let total = q.fetch_one(pool).await?;
    let data = fetch(pool, req, per_page, (page - 1) * per_page).await?;
    Ok(HttpResponse::Ok().json(ApiResponse::success(serde_json::json!({
        "metadata": { "name": "Empty Bottles Report", "preset": PRESET, "total_items": total, "generated_at": Utc::now() },
        "data": data,
        "pagination": PaginationInfo { page, per_page, total, total_pages: (total + per_page - 1) / per_page },
    }))))
}

const HEADERS: [&str; 17] = [
    "Reagent", "CAS", "Batch Number", "Bottle #", "Bottle Size", "Unit", "State", "Emptied", "Emptied By",
    "Remainder Written Off", "Opened", "Disposed", "Location", "Catalog #", "Supplier", "Batch Status", "Left in Batch",
];

enum Cell {
    Text(String),
    Number(f64),
    None,
}

fn cells(r: &EmptyBottleRow) -> [Cell; 17] {
    let text = |s: &Option<String>| s.clone().map(Cell::Text).unwrap_or(Cell::None);
    let day = |d: &Option<DateTime<Utc>>| d.map(|d| Cell::Text(d.format("%Y-%m-%d").to_string())).unwrap_or(Cell::None);
    [
        Cell::Text(r.reagent_name.clone()), text(&r.cas_number), Cell::Text(r.batch_number.clone()),
        Cell::Number(r.sequence_number as f64), Cell::Number(r.original_quantity), Cell::Text(r.unit.clone()),
        Cell::Text(r.bottle_status.clone()), day(&r.emptied_at), text(&r.emptied_by),
        r.written_off.map(Cell::Number).unwrap_or(Cell::None), day(&r.opened_at), day(&r.disposed_at),
        text(&r.location), text(&r.cat_number), text(&r.supplier), Cell::Text(r.batch_status.clone()),
        Cell::Number(r.batch_quantity),
    ]
}

pub async fn export(pool: &SqlitePool, req: &GenerateReportRequest) -> ApiResult<HttpResponse> {
    let rows = fetch(pool, req, EXPORT_LIMIT, 0).await?;
    let stamp = Utc::now().format("%Y%m%d_%H%M%S");
    let xlsx = matches!(req.format.as_deref().map(str::to_lowercase).as_deref(), Some("xlsx") | Some("excel"));
    if !xlsx {
        let mut out = format!("\u{FEFF}{}\r\n", HEADERS.join(","));
        for r in &rows {
            let line: Vec<String> = cells(r).iter().map(|c| match c {
                Cell::Text(s) => escape_csv_field(s),
                Cell::Number(n) => n.to_string(),
                Cell::None => String::new(),
            }).collect();
            out.push_str(&line.join(","));
            out.push_str("\r\n");
        }
        return Ok(HttpResponse::Ok()
            .insert_header(("Content-Type", "text/csv; charset=utf-8"))
            .insert_header(("Content-Disposition", format!("attachment; filename=\"report_{}_{}.csv\"", PRESET, stamp)))
            .body(out));
    }

    use rust_xlsxwriter::{Color, Format, Workbook};
    let fail = |e: rust_xlsxwriter::XlsxError| ApiError::InternalServerError(format!("XLSX: {}", e));
    let head = Format::new().set_bold().set_background_color(Color::RGB(0xE2E8F0));
    let mut wb = Workbook::new();
    let ws = wb.add_worksheet();
    ws.set_name(PRESET).map_err(fail)?;
    for (c, h) in HEADERS.iter().enumerate() {
        ws.write_with_format(0, c as u16, *h, &head).map_err(fail)?;
    }
    for (i, r) in rows.iter().enumerate() {
        for (c, cell) in cells(r).iter().enumerate() {
            match cell {
                Cell::Text(s) => { ws.write_string(i as u32 + 1, c as u16, s).map_err(fail)?; }
                Cell::Number(n) => { ws.write_number(i as u32 + 1, c as u16, *n).map_err(fail)?; }
                Cell::None => {}
            }
        }
    }
    ws.set_freeze_panes(1, 0).map_err(fail)?;
    ws.autofit();
    let buf = wb.save_to_buffer().map_err(fail)?;
    Ok(HttpResponse::Ok()
        .insert_header(("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"))
        .insert_header(("Content-Disposition", format!("attachment; filename=\"report_{}_{}.xlsx\"", PRESET, stamp)))
        .body(buf))
}
