// src/consumption.rs
//! Single write-off path for reagent stock.
//!
//! Every way of using a reagent (container "Use", batch-level use with
//! auto-distribution, dispense by units, experiment consumption) goes through
//! `consume_from_batch`, so they all share:
//!   - one transaction with the write lock taken up front (no lost updates),
//!   - availability checks against containers (physical truth) and reservations,
//!   - FIFO draw from containers: opened first, then sealed, by sequence number,
//!   - one status machine for containers and batches,
//!   - a usage_logs row for every write-off.
//!
//! Audit entries are written by callers *after* commit (they need the request).

use chrono::{DateTime, Utc};
use serde::Serialize;
use sqlx::SqliteConnection;
use uuid::Uuid;

use crate::audit::ChangeSet;
use crate::error::{ApiError, ApiResult};

/// Tolerance for float comparisons of quantities
const QTY_EPS: f64 = 1e-9;
/// A container/batch at or below this quantity counts as empty (unchanged legacy threshold)
const EMPTY_EPS: f64 = 0.001;
/// Default low-stock threshold, in % of a batch's original quantity
pub const DEFAULT_LOW_STOCK_PERCENT: f64 = 20.0;
static LOW_STOCK_PERCENT: std::sync::OnceLock<f64> = std::sync::OnceLock::new();

/// Low-stock threshold in % of the original quantity, the single rule used
/// by the batch status machine, dashboard, low-stock list and reports.
/// A percentage is unit-free: 10 L of a 25 L drum and 10 mg of a 100 mg vial
/// are judged by how much of the package is left, not by the raw number.
/// Configured with `LOW_STOCK_PERCENT` (0 < p < 100) in the environment/.env.
pub fn low_stock_percent() -> f64 {
    *LOW_STOCK_PERCENT.get_or_init(|| {
        parse_low_stock_percent(std::env::var("LOW_STOCK_PERCENT").ok().as_deref())
    })
}

pub fn low_stock_ratio() -> f64 {
    low_stock_percent() / 100.0
}

fn parse_low_stock_percent(value: Option<&str>) -> f64 {
    value
        .and_then(|s| s.trim().trim_end_matches('%').trim().parse::<f64>().ok())
        .filter(|p| p.is_finite() && *p > 0.0 && *p < 100.0)
        .unwrap_or(DEFAULT_LOW_STOCK_PERCENT)
}

/// Re-applies the current low-stock threshold to stored statuses
/// (available <-> low_stock only), so changing `LOW_STOCK_PERCENT` takes
/// effect for every batch at startup, not only for the ones used afterwards.
/// Returns the number of batches whose status changed.
pub async fn sync_low_stock_statuses(pool: &sqlx::SqlitePool) -> Result<u64, sqlx::Error> {
    let ratio = low_stock_ratio();
    let mut tx = pool.begin().await?;
    let to_low = sqlx::query(
        "UPDATE batches SET status = 'low_stock' \
         WHERE status = 'available' AND deleted_at IS NULL \
           AND original_quantity > 0 AND quantity > ? AND quantity <= original_quantity * ?",
    )
    .bind(EMPTY_EPS)
    .bind(ratio)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    let to_available = sqlx::query(
        "UPDATE batches SET status = 'available' \
         WHERE status = 'low_stock' AND deleted_at IS NULL \
           AND (original_quantity IS NULL OR original_quantity <= 0 OR quantity > original_quantity * ?)",
    )
    .bind(ratio)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    tx.commit().await?;
    Ok(to_low + to_available)
}

/// Strip float noise (0.30000000000000004 -> 0.3) before storing
fn tidy(x: f64) -> f64 {
    let r = (x * 1e9).round() / 1e9;
    if r.abs() < QTY_EPS { 0.0 } else { r }
}

// ==================== STATUS MACHINE ====================

pub fn compute_container_status(quantity: f64, original_quantity: f64) -> &'static str {
    if quantity <= EMPTY_EPS {
        "empty"
    } else if (quantity - original_quantity).abs() < EMPTY_EPS {
        "full"
    } else {
        "partial"
    }
}

/// Batch status after a quantity change.
/// Depleted when every container is gone or the quantity is effectively zero;
/// an expired batch stays expired; otherwise the low-stock % rule.
pub fn compute_batch_status(
    new_quantity: f64,
    original_quantity: f64,
    has_containers: bool,
    active_containers: i64,
    status_before: &str,
) -> &'static str {
    if (has_containers && active_containers == 0) || new_quantity <= EMPTY_EPS {
        "depleted"
    } else if status_before == "expired" {
        "expired"
    } else if original_quantity > 0.0 && new_quantity <= original_quantity * low_stock_ratio() {
        "low_stock"
    } else {
        "available"
    }
}

// ==================== REQUEST / RESULT ====================

pub struct ConsumeRequest<'a> {
    pub batch_id: &'a str,
    pub quantity: f64,
    pub user_id: Option<&'a str>,
    /// Draw only from this container; None = auto-distribute across containers
    pub container_id: Option<&'a str>,
    /// Auto-distribute only across these containers (e.g. a selected group)
    pub container_ids: Option<&'a [String]>,
    pub purpose: Option<&'a str>,
    pub notes: Option<&'a str>,
    pub experiment_id: Option<&'a str>,
    /// Part of batch.reserved_quantity this write-off fulfils (experiments)
    pub release_reserved: f64,
    /// Explicit confirmation to use an expired batch (expiry passed or status 'expired')
    pub allow_expired: bool,
    /// Why an expired batch is used. Required for ad-hoc use; recorded in
    /// usage_logs.notes and the audit entry.
    pub expired_reason: Option<&'a str>,
    /// Where the write-off came from, for the bottle history
    /// (container_history::source: web, scan, experiment, system)
    pub source: &'a str,
    /// The bottle is physically empty and `quantity` is what the record still says.
    /// The stock is already gone, so neither expiry nor reservations can stop this.
    pub bottle_empty: bool,
}

/// Purpose in usage_logs, so losses can be told from ordinary use
pub const BOTTLE_EMPTY_PURPOSE: &str = "Bottle empty: remainder written off";

impl<'a> ConsumeRequest<'a> {
    pub fn new(batch_id: &'a str, quantity: f64, user_id: Option<&'a str>) -> Self {
        Self {
            batch_id,
            quantity,
            user_id,
            container_id: None,
            container_ids: None,
            purpose: None,
            notes: None,
            experiment_id: None,
            release_reserved: 0.0,
            allow_expired: false,
            expired_reason: None,
            source: crate::container_history::source::WEB,
            bottle_empty: false,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ContainerDraw {
    pub container_id: String,
    pub sequence_number: i64,
    pub quantity_before: f64,
    pub quantity_after: f64,
    pub status: String,
    /// The bottle was sealed before this draw
    pub opened_now: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConsumeResult {
    pub usage_id: String,
    pub batch_id: String,
    pub reagent_id: String,
    pub reagent_name: String,
    pub batch_number: String,
    pub unit: String,
    pub quantity_used: f64,
    pub batch_quantity_before: f64,
    pub batch_quantity_after: f64,
    pub status_before: String,
    pub status_after: String,
    pub containers: Vec<ContainerDraw>,
    /// Set when an expired batch was used
    pub expired_use: Option<ExpiredUse>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ExpiredUse {
    pub expiry_date: Option<String>,
    pub reason: String,
}

impl ConsumeResult {
    pub fn audit_changes(&self) -> ChangeSet {
        let mut cs = ChangeSet::new();
        cs.add_f64("quantity", self.batch_quantity_before, self.batch_quantity_after);
        if self.status_before != self.status_after {
            cs.add("status", &self.status_before, &self.status_after);
        }
        for c in &self.containers {
            cs.add_f64(
                &format!("container #{} quantity", c.sequence_number),
                c.quantity_before,
                c.quantity_after,
            );
        }
        if let Some(e) = &self.expired_use {
            cs.created("expired_use_reason", &e.reason);
        }
        cs
    }

    /// Audit text, e.g. `Used 2 g from reagent "Acetone" batch A-1, containers #1, #2 (remaining: 8 g)`
    pub fn describe(&self, context: Option<&str>) -> String {
        let from = match self.containers.len() {
            0 => String::new(),
            1 => format!(", container #{}", self.containers[0].sequence_number),
            _ => format!(
                ", containers {}",
                self.containers.iter()
                    .map(|c| format!("#{}", c.sequence_number))
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
        };
        let ctx = context.map(|c| format!(" {}", c)).unwrap_or_default();
        let expired = match &self.expired_use {
            Some(e) => format!(
                " [EXPIRED batch, expiry {}; reason: {}]",
                e.expiry_date.as_deref().unwrap_or("n/a"), e.reason
            ),
            None => String::new(),
        };
        format!(
            "Used {} {} from reagent \"{}\" batch {}{}{} (remaining: {} {}){}",
            self.quantity_used, self.unit, self.reagent_name, self.batch_number,
            from, ctx, self.batch_quantity_after, self.unit, expired
        )
    }
}

// ==================== CORE ====================

#[derive(sqlx::FromRow)]
struct BatchRow {
    reagent_id: String,
    reagent_name: String,
    batch_number: String,
    unit: String,
    quantity: f64,
    original_quantity: f64,
    reserved_quantity: f64,
    status: String,
    expiry_date: Option<DateTime<Utc>>,
}

#[derive(sqlx::FromRow)]
struct ContainerRow {
    id: String,
    sequence_number: i64,
    quantity: f64,
    original_quantity: f64,
    is_opened: bool,
    status: String,
}

/// Write off `req.quantity` from a batch. Must run inside a transaction:
/// pass `&mut *tx`. Nothing is committed here.
pub async fn consume_from_batch(
    conn: &mut SqliteConnection,
    req: ConsumeRequest<'_>,
) -> ApiResult<ConsumeResult> {
    if !(req.quantity.is_finite() && req.quantity > 0.0) {
        return Err(ApiError::bad_request("Quantity must be a positive number"));
    }
    let now = Utc::now();

    // 1. Take the write lock first. A transaction whose first statement is a
    //    write holds the lock from here on, so concurrent write-offs serialize
    //    and every read below sees the latest committed state.
    let touched = sqlx::query(
        "UPDATE batches SET updated_at = updated_at WHERE id = ? AND deleted_at IS NULL"
    )
        .bind(req.batch_id)
        .execute(&mut *conn)
        .await?
        .rows_affected();
    if touched == 0 {
        return Err(ApiError::batch_not_found(req.batch_id));
    }

    // 2. Batch state
    let batch: BatchRow = sqlx::query_as(
        "SELECT b.reagent_id, r.name AS reagent_name, b.batch_number, b.unit, b.quantity, \
                COALESCE(b.original_quantity, b.quantity) AS original_quantity, \
                COALESCE(b.reserved_quantity, 0) AS reserved_quantity, b.status, b.expiry_date \
         FROM batches b JOIN reagents r ON r.id = b.reagent_id \
         WHERE b.id = ? AND r.deleted_at IS NULL"
    )
        .bind(req.batch_id)
        .fetch_optional(&mut *conn)
        .await?
        .ok_or_else(|| ApiError::batch_not_found(req.batch_id))?;

    match batch.status.as_str() {
        "available" | "low_stock" | "in_use" | "expired" => {}
        "depleted" => return Err(ApiError::bad_request(&format!(
            "Batch {} is depleted", batch.batch_number
        ))),
        other => return Err(ApiError::bad_request(&format!(
            "Batch {} is not available for use (status '{}')", batch.batch_number, other
        ))),
    }

    // Expired = status 'expired' or expiry date already passed (the background
    // job flips the status only hourly). Expired stock may still be fit for use,
    // so it is allowed, but only on explicit confirmation with a reason.
    let expiry_str = batch.expiry_date.map(|d| d.format("%Y-%m-%d").to_string());
    let is_expired = batch.status == "expired"
        || batch.expiry_date.map(|d| d <= now).unwrap_or(false);
    let expired_use = if is_expired && !req.bottle_empty {
        if !req.allow_expired {
            return Err(ApiError::BadRequest(format!(
                "Batch {} expired on {}. To use it anyway, confirm and give a reason.",
                batch.batch_number, expiry_str.as_deref().unwrap_or("n/a")
            )));
        }
        let reason = req.expired_reason.map(str::trim).filter(|r| !r.is_empty());
        let reason = match reason {
            Some(r) => r.chars().take(500).collect::<String>(),
            None => return Err(ApiError::bad_request(
                "A reason is required to use an expired batch"
            )),
        };
        Some(ExpiredUse { expiry_date: expiry_str.clone(), reason })
    } else {
        None
    };

    // 3. Reservations: stock reserved for experiments is not free to use,
    //    except the part this write-off fulfils.
    let release = if req.bottle_empty {
        req.quantity - (batch.quantity - batch.reserved_quantity)
    } else {
        req.release_reserved
    };
    let release = release.max(0.0).min(batch.reserved_quantity);
    let reserved_for_others = (batch.reserved_quantity - release).max(0.0);
    let usable = batch.quantity - reserved_for_others;
    if req.quantity > usable + QTY_EPS {
        return Err(ApiError::BadRequest(if reserved_for_others > QTY_EPS {
            format!(
                "Insufficient quantity in batch {}: requested {} {}, available {} {} ({} {} reserved for experiments)",
                batch.batch_number, req.quantity, batch.unit, tidy(usable.max(0.0)), batch.unit,
                tidy(reserved_for_others), batch.unit
            )
        } else {
            format!(
                "Insufficient quantity in batch {}: requested {} {}, available {} {}",
                batch.batch_number, req.quantity, batch.unit, tidy(batch.quantity.max(0.0)), batch.unit
            )
        }));
    }

    // 4. Containers (physical truth)
    let (total_containers,): (i64,) = sqlx::query_as(
        "SELECT COUNT(*) FROM batch_containers WHERE batch_id = ?"
    )
        .bind(req.batch_id)
        .fetch_one(&mut *conn)
        .await?;

    let mut draws: Vec<ContainerDraw> = Vec::new();

    if total_containers > 0 {
        let candidates: Vec<ContainerRow> = if let Some(cid) = req.container_id {
            let c: ContainerRow = sqlx::query_as(
                "SELECT id, sequence_number, quantity, original_quantity, is_opened, status \
                 FROM batch_containers WHERE id = ? AND batch_id = ?"
            )
                .bind(cid)
                .bind(req.batch_id)
                .fetch_optional(&mut *conn)
                .await?
                .ok_or_else(|| ApiError::not_found("Container"))?;
            if c.status == "empty" || c.status == "disposed" {
                return Err(ApiError::bad_request(&format!(
                    "Container #{} is {}", c.sequence_number, c.status
                )));
            }
            vec![c]
        } else {
            let only = match req.container_ids {
                Some(ids) if !ids.is_empty() => format!(
                    " AND id IN ({})", vec!["?"; ids.len()].join(", ")
                ),
                _ => String::new(),
            };
            let sql = format!(
                "SELECT id, sequence_number, quantity, original_quantity, is_opened, status \
                 FROM batch_containers \
                 WHERE batch_id = ? AND status NOT IN ('empty', 'disposed') AND quantity > 0{} \
                 ORDER BY is_opened DESC, sequence_number ASC",
                only
            );
            let mut q = sqlx::query_as::<_, ContainerRow>(&sql).bind(req.batch_id);
            if let Some(ids) = req.container_ids {
                for id in ids {
                    q = q.bind(id);
                }
            }
            q.fetch_all(&mut *conn).await?
        };

        let in_containers: f64 = candidates.iter().map(|c| c.quantity).sum();
        if req.quantity > in_containers + QTY_EPS {
            return Err(ApiError::BadRequest(match req.container_id {
                Some(_) => format!(
                    "Insufficient quantity in container #{}: requested {} {}, available {} {}",
                    candidates[0].sequence_number, req.quantity, batch.unit,
                    tidy(in_containers), batch.unit
                ),
                None => format!(
                    "Insufficient quantity in {} of batch {}: requested {} {}, available {} {}",
                    if req.container_ids.is_some() { "selected containers" } else { "containers" },
                    batch.batch_number, req.quantity, batch.unit, tidy(in_containers), batch.unit
                ),
            }));
        }

        let mut remaining = req.quantity;
        for c in candidates {
            if remaining <= QTY_EPS {
                break;
            }
            let take = if remaining >= c.quantity - QTY_EPS { c.quantity } else { remaining };
            remaining -= take;

            let after = tidy((c.quantity - take).max(0.0));
            let status = compute_container_status(after, c.original_quantity);

            if c.is_opened {
                sqlx::query(
                    "UPDATE batch_containers SET quantity = ?, status = ?, updated_at = ? WHERE id = ?"
                )
                    .bind(after).bind(status).bind(now).bind(&c.id)
                    .execute(&mut *conn)
                    .await?;
            } else {
                sqlx::query(
                    "UPDATE batch_containers \
                     SET quantity = ?, status = ?, is_opened = 1, opened_at = ?, opened_by = ?, updated_at = ? \
                     WHERE id = ?"
                )
                    .bind(after).bind(status).bind(now).bind(req.user_id).bind(now).bind(&c.id)
                    .execute(&mut *conn)
                    .await?;
            }

            draws.push(ContainerDraw {
                container_id: c.id,
                sequence_number: c.sequence_number,
                quantity_before: c.quantity,
                quantity_after: after,
                status: status.to_string(),
                opened_now: !c.is_opened,
            });
        }
    } else if req.container_id.is_some() {
        return Err(ApiError::not_found("Container"));
    }

    // 5. Batch quantity + status
    let new_quantity = tidy((batch.quantity - req.quantity).max(0.0));
    let active_containers: i64 = if total_containers > 0 {
        sqlx::query_scalar(
            "SELECT COUNT(*) FROM batch_containers WHERE batch_id = ? AND status NOT IN ('empty', 'disposed')"
        )
            .bind(req.batch_id)
            .fetch_one(&mut *conn)
            .await?
    } else {
        0
    };
    let status_after = compute_batch_status(
        new_quantity, batch.original_quantity, total_containers > 0, active_containers,
        if is_expired { "expired" } else { &batch.status },
    );

    sqlx::query(
        "UPDATE batches SET quantity = ?, status = ?, \
                reserved_quantity = MAX(0, COALESCE(reserved_quantity, 0) - ?), \
                updated_by = COALESCE(?, updated_by), updated_at = ? \
         WHERE id = ?"
    )
        .bind(new_quantity)
        .bind(status_after)
        .bind(release)
        .bind(req.user_id)
        .bind(now)
        .bind(req.batch_id)
        .execute(&mut *conn)
        .await?;

    // The shelf of an emptied bottle is no longer a place of this batch
    for d in draws.iter().filter(|d| d.status == "empty") {
        let placed: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM batch_placements WHERE container_id = ?)")
            .bind(&d.container_id)
            .fetch_one(&mut *conn)
            .await?;
        if placed {
            crate::container_handlers::sync_batch_location_on(&mut *conn, req.batch_id).await?;
            break;
        }
    }

    // 6. Usage log (the expired-use reason is kept here durably: audit_logs are pruned)
    let usage_id = Uuid::new_v4().to_string();
    let notes: Option<String> = match (&expired_use, req.notes) {
        (Some(e), n) => Some(
            format!(
                "Expired batch used (expiry {}). Reason: {}{}",
                e.expiry_date.as_deref().unwrap_or("n/a"),
                e.reason,
                n.map(|n| format!(" | {}", n)).unwrap_or_default()
            )
            .chars()
            .take(1000)
            .collect(),
        ),
        (None, n) => n.map(str::to_string),
    };
    sqlx::query(
        "INSERT INTO usage_logs \
         (id, reagent_id, batch_id, user_id, experiment_id, quantity_used, unit, purpose, notes, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
        .bind(&usage_id)
        .bind(&batch.reagent_id)
        .bind(req.batch_id)
        .bind(req.user_id)
        .bind(req.experiment_id)
        .bind(req.quantity)
        .bind(&batch.unit)
        .bind(req.purpose.map(|p| p.chars().take(500).collect::<String>()))
        .bind(notes)
        .bind(now)
        .execute(&mut *conn)
        .await?;

    // 7. Bottle history: opened / used / emptied, per container drawn from
    {
        use crate::container_history::{event, record_event, NewEvent};
        for d in &draws {
            if d.opened_now {
                record_event(conn, &NewEvent::new(&d.container_id, event::OPENED, req.source, req.user_id)).await?;
            }
            if req.bottle_empty {
                let mut ev = NewEvent::new(&d.container_id, event::EMPTIED, req.source, req.user_id);
                ev.quantity = Some(tidy(d.quantity_before));
                ev.quantity_after = Some(0.0);
                record_event(conn, &ev).await?;
                continue;
            }
            let mut used = NewEvent::new(&d.container_id, event::USED, req.source, req.user_id);
            used.quantity = Some(tidy(d.quantity_before - d.quantity_after));
            used.quantity_after = Some(d.quantity_after);
            used.note = req.purpose;
            record_event(conn, &used).await?;
            if d.status == "empty" {
                record_event(conn, &NewEvent::new(&d.container_id, event::EMPTIED, req.source, req.user_id)).await?;
            }
        }
    }

    Ok(ConsumeResult {
        usage_id,
        batch_id: req.batch_id.to_string(),
        reagent_id: batch.reagent_id,
        reagent_name: batch.reagent_name,
        batch_number: batch.batch_number,
        unit: batch.unit,
        quantity_used: req.quantity,
        batch_quantity_before: batch.quantity,
        batch_quantity_after: new_quantity,
        status_before: batch.status,
        status_after: status_after.to_string(),
        containers: draws,
        expired_use,
    })
}

// ==================== EXPERIMENTS ====================

/// Consume one experiment reagent link. Marks it consumed atomically, so two
/// concurrent requests cannot write the same link off twice.
/// Returns Ok(None) if the link was already consumed or has no quantity.
pub async fn consume_experiment_link(
    conn: &mut SqliteConnection,
    link_id: &str,
    batch_id: &str,
    planned_quantity: Option<f64>,
    experiment_id: &str,
    experiment_title: &str,
    user_id: Option<&str>,
) -> ApiResult<Option<ConsumeResult>> {
    let marked = sqlx::query(
        "UPDATE experiment_reagents SET is_consumed = 1 WHERE id = ? AND is_consumed = 0"
    )
        .bind(link_id)
        .execute(&mut *conn)
        .await?
        .rows_affected();
    if marked == 0 {
        return Ok(None);
    }

    let qty = planned_quantity.unwrap_or(0.0);
    if qty <= 0.0 {
        return Ok(None);
    }

    let purpose = format!("Experiment: {}", experiment_title);
    let mut req = ConsumeRequest::new(batch_id, qty, user_id);
    req.purpose = Some(&purpose);
    req.experiment_id = Some(experiment_id);
    req.release_reserved = qty;
    // Stock was reserved for this experiment; if it expired meanwhile the
    // write-off still records what was physically used.
    let expired_reason = format!("consumed by experiment \"{}\" (reserved stock)", experiment_title);
    req.allow_expired = true;
    req.expired_reason = Some(&expired_reason);
    req.source = crate::container_history::source::EXPERIMENT;

    consume_from_batch(conn, req).await.map(Some)
}

/// Pending (not yet consumed) reagent links of an experiment
#[derive(Debug, sqlx::FromRow)]
pub struct PendingLink {
    pub id: String,
    pub batch_id: String,
    pub planned_quantity: Option<f64>,
}

pub async fn pending_experiment_links(
    conn: &mut SqliteConnection,
    experiment_id: &str,
) -> ApiResult<Vec<PendingLink>> {
    Ok(sqlx::query_as(
        "SELECT id, batch_id, planned_quantity FROM experiment_reagents \
         WHERE experiment_id = ? AND is_consumed = 0 ORDER BY created_at"
    )
        .bind(experiment_id)
        .fetch_all(&mut *conn)
        .await?)
}

/// Consume all pending links of an experiment (interactive completion).
/// Any failure aborts the whole operation: the caller's transaction is not committed.
pub async fn consume_experiment(
    conn: &mut SqliteConnection,
    experiment_id: &str,
    experiment_title: &str,
    user_id: Option<&str>,
) -> ApiResult<Vec<ConsumeResult>> {
    let links = pending_experiment_links(&mut *conn, experiment_id).await?;
    let mut results = Vec::new();
    for link in links {
        let res = consume_experiment_link(
            &mut *conn, &link.id, &link.batch_id, link.planned_quantity,
            experiment_id, experiment_title, user_id,
        )
            .await
            .map_err(|e| match e {
                ApiError::BadRequest(msg) => ApiError::BadRequest(format!(
                    "Cannot complete experiment: {}", msg
                )),
                other => other,
            })?;
        if let Some(r) = res {
            results.push(r);
        }
    }
    Ok(results)
}

// ==================== TESTS ====================

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::SqlitePool;

    async fn setup() -> SqlitePool {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        for ddl in [
            "CREATE TABLE reagents (id TEXT PRIMARY KEY, name TEXT, deleted_at TEXT)",
            "CREATE TABLE batches (id TEXT PRIMARY KEY, reagent_id TEXT, batch_number TEXT, unit TEXT, \
             quantity REAL, original_quantity REAL, reserved_quantity REAL DEFAULT 0, status TEXT, \
             deleted_at TEXT, updated_by TEXT, updated_at TEXT, expiry_date TEXT)",
            "CREATE TABLE batch_containers (id TEXT PRIMARY KEY, batch_id TEXT, sequence_number INTEGER, \
             quantity REAL, original_quantity REAL, is_opened INTEGER DEFAULT 0, opened_at TEXT, \
             opened_by TEXT, status TEXT, updated_at TEXT)",
            "CREATE TABLE usage_logs (id TEXT PRIMARY KEY, reagent_id TEXT, batch_id TEXT, user_id TEXT, \
             experiment_id TEXT, quantity_used REAL CHECK(quantity_used > 0), unit TEXT, purpose TEXT, \
             notes TEXT, created_at TEXT)",
            "CREATE TABLE experiment_reagents (id TEXT PRIMARY KEY, experiment_id TEXT, batch_id TEXT, \
             planned_quantity REAL, is_consumed INTEGER DEFAULT 0, created_at TEXT)",
            "CREATE TABLE batch_placements (id TEXT PRIMARY KEY, container_id TEXT, position_id TEXT)",
            "INSERT INTO reagents VALUES ('r1', 'Acetone', NULL)",
        ] {
            sqlx::query(ddl).execute(&pool).await.unwrap();
        }
        for ddl in crate::container_history::MIGRATIONS {
            sqlx::query(ddl).execute(&pool).await.unwrap();
        }
        pool
    }

    async fn add_batch(pool: &SqlitePool, id: &str, qty: f64, reserved: f64, status: &str) {
        sqlx::query("INSERT INTO batches VALUES (?, 'r1', ?, 'g', ?, ?, ?, ?, NULL, NULL, NULL, NULL)")
            .bind(id).bind(format!("B-{}", id)).bind(qty).bind(qty).bind(reserved).bind(status)
            .execute(pool).await.unwrap();
    }

    async fn add_container(pool: &SqlitePool, id: &str, batch: &str, seq: i64, qty: f64, opened: bool) {
        let status = if opened { "partial" } else { "full" };
        sqlx::query("INSERT INTO batch_containers VALUES (?, ?, ?, ?, 1.0, ?, NULL, NULL, ?, NULL)")
            .bind(id).bind(batch).bind(seq).bind(qty).bind(opened).bind(status)
            .execute(pool).await.unwrap();
    }

    async fn container_qty(pool: &SqlitePool, id: &str) -> f64 {
        sqlx::query_scalar("SELECT quantity FROM batch_containers WHERE id = ?")
            .bind(id).fetch_one(pool).await.unwrap()
    }

    async fn batch_state(pool: &SqlitePool, id: &str) -> (f64, String, f64) {
        sqlx::query_as("SELECT quantity, status, reserved_quantity FROM batches WHERE id = ?")
            .bind(id).fetch_one(pool).await.unwrap()
    }

    #[tokio::test]
    async fn draws_opened_containers_first_then_by_sequence() {
        let pool = setup().await;
        add_batch(&pool, "b", 3.0, 0.0, "available").await;
        add_container(&pool, "c1", "b", 1, 1.0, false).await;
        add_container(&pool, "c2", "b", 2, 0.5, true).await;
        add_container(&pool, "c3", "b", 3, 1.0, false).await;

        let mut tx = pool.begin().await.unwrap();
        let r = consume_from_batch(&mut *tx, ConsumeRequest::new("b", 1.2, Some("u"))).await.unwrap();
        tx.commit().await.unwrap();

        let order: Vec<i64> = r.containers.iter().map(|c| c.sequence_number).collect();
        assert_eq!(order, vec![2, 1]);
        assert_eq!(container_qty(&pool, "c2").await, 0.0);
        assert!((container_qty(&pool, "c1").await - 0.3).abs() < 1e-12);
        assert_eq!(container_qty(&pool, "c3").await, 1.0);
        let (q, s, _) = batch_state(&pool, "b").await;
        assert!((q - 1.8).abs() < 1e-12);
        assert_eq!(s, "available");

        // Bottle history: c2 was already open and is now empty; c1 was sealed
        let events: Vec<(String, String, Option<f64>, Option<f64>)> = sqlx::query_as(
            "SELECT container_id, event_type, quantity, quantity_after FROM container_events ORDER BY rowid",
        ).fetch_all(&pool).await.unwrap();
        assert_eq!(events, vec![
            ("c2".into(), "used".into(), Some(0.5), Some(0.0)),
            ("c2".into(), "emptied".into(), None, None),
            ("c1".into(), "opened".into(), None, None),
            ("c1".into(), "used".into(), Some(0.7), Some(0.3)),
        ]);
    }

    #[tokio::test]
    async fn group_selection_limits_the_draw() {
        let pool = setup().await;
        add_batch(&pool, "b", 3.0, 0.0, "available").await;
        add_container(&pool, "c1", "b", 1, 1.0, true).await;
        add_container(&pool, "c2", "b", 2, 1.0, false).await;
        add_container(&pool, "c3", "b", 3, 1.0, false).await;

        let group = vec!["c2".to_string(), "c3".to_string()];
        let mut tx = pool.begin().await.unwrap();
        let mut req = ConsumeRequest::new("b", 1.5, None);
        req.container_ids = Some(&group);
        consume_from_batch(&mut *tx, req).await.unwrap();
        tx.commit().await.unwrap();

        assert_eq!(container_qty(&pool, "c1").await, 1.0);
        assert_eq!(container_qty(&pool, "c2").await, 0.0);
        assert_eq!(container_qty(&pool, "c3").await, 0.5);
    }

    #[tokio::test]
    async fn rejects_more_than_containers_hold_and_changes_nothing() {
        let pool = setup().await;
        add_batch(&pool, "b", 2.0, 0.0, "available").await;
        add_container(&pool, "c1", "b", 1, 1.0, false).await;
        add_container(&pool, "c2", "b", 2, 1.0, false).await;

        let mut tx = pool.begin().await.unwrap();
        let err = consume_from_batch(&mut *tx, ConsumeRequest::new("b", 2.5, None)).await;
        assert!(err.is_err());
        drop(tx); // rollback
        assert_eq!(container_qty(&pool, "c1").await, 1.0);
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM usage_logs").fetch_one(&pool).await.unwrap();
        assert_eq!(n, 0);
    }

    #[tokio::test]
    async fn reserved_stock_is_protected_except_for_its_experiment() {
        let pool = setup().await;
        add_batch(&pool, "b", 10.0, 6.0, "available").await;

        let mut tx = pool.begin().await.unwrap();
        assert!(consume_from_batch(&mut *tx, ConsumeRequest::new("b", 5.0, None)).await.is_err());
        drop(tx);

        let mut tx = pool.begin().await.unwrap();
        let mut req = ConsumeRequest::new("b", 6.0, None);
        req.release_reserved = 6.0;
        consume_from_batch(&mut *tx, req).await.unwrap();
        tx.commit().await.unwrap();
        let (q, s, reserved) = batch_state(&pool, "b").await;
        assert_eq!((q, reserved), (4.0, 0.0));
        assert_eq!(s, "available");
    }

    #[tokio::test]
    async fn last_container_depletes_batch_and_float_noise_is_cleaned() {
        let pool = setup().await;
        add_batch(&pool, "b", 0.3, 0.0, "available").await;
        for (i, id) in ["c1", "c2", "c3"].iter().enumerate() {
            add_container(&pool, id, "b", i as i64 + 1, 0.1, false).await;
        }
        let mut tx = pool.begin().await.unwrap();
        let r = consume_from_batch(&mut *tx, ConsumeRequest::new("b", 0.3, None)).await.unwrap();
        tx.commit().await.unwrap();
        assert_eq!(r.containers.len(), 3);
        let (q, s, _) = batch_state(&pool, "b").await;
        assert_eq!(q, 0.0);
        assert_eq!(s, "depleted");
    }

    #[tokio::test]
    async fn expired_batch_needs_confirmation_and_reason() {
        let pool = setup().await;
        add_batch(&pool, "b", 5.0, 0.0, "expired").await;
        let mut tx = pool.begin().await.unwrap();

        // no confirmation
        assert!(consume_from_batch(&mut *tx, ConsumeRequest::new("b", 1.0, None)).await.is_err());
        // confirmation without reason
        let mut req = ConsumeRequest::new("b", 1.0, None);
        req.allow_expired = true;
        req.expired_reason = Some("   ");
        assert!(consume_from_batch(&mut *tx, req).await.is_err());
        // confirmation with reason
        let mut req = ConsumeRequest::new("b", 1.0, None);
        req.allow_expired = true;
        req.expired_reason = Some("purity checked by titration, 99.1%");
        let r = consume_from_batch(&mut *tx, req).await.unwrap();
        tx.commit().await.unwrap();

        assert_eq!(r.status_after, "expired");
        assert!(r.describe(None).contains("EXPIRED"));
        let notes: String = sqlx::query_scalar("SELECT notes FROM usage_logs").fetch_one(&pool).await.unwrap();
        assert!(notes.contains("titration"));
    }

    #[tokio::test]
    async fn past_expiry_date_counts_as_expired_even_if_status_lags() {
        let pool = setup().await;
        add_batch(&pool, "b", 5.0, 0.0, "available").await;
        sqlx::query("UPDATE batches SET expiry_date = datetime('now', '-1 day') WHERE id = 'b'")
            .execute(&pool).await.unwrap();
        let mut tx = pool.begin().await.unwrap();
        match consume_from_batch(&mut *tx, ConsumeRequest::new("b", 1.0, None)).await {
            Err(ApiError::BadRequest(msg)) => assert!(msg.contains("expired on"), "{}", msg),
            other => panic!("expected expired error, got {:?}", other.map(|r| r.status_after)),
        }
    }

    #[tokio::test]
    async fn experiment_link_is_consumed_only_once() {
        let pool = setup().await;
        add_batch(&pool, "b", 10.0, 2.0, "available").await;
        sqlx::query("INSERT INTO experiment_reagents VALUES ('l1', 'e1', 'b', 2.0, 0, datetime('now'))")
            .execute(&pool).await.unwrap();

        let mut tx = pool.begin().await.unwrap();
        let first = consume_experiment_link(&mut *tx, "l1", "b", Some(2.0), "e1", "Titration", None).await.unwrap();
        let second = consume_experiment_link(&mut *tx, "l1", "b", Some(2.0), "e1", "Titration", None).await.unwrap();
        tx.commit().await.unwrap();

        assert!(first.is_some());
        assert!(second.is_none());
        let (q, _, reserved) = batch_state(&pool, "b").await;
        assert_eq!((q, reserved), (8.0, 0.0));
    }

    #[test]
    fn batch_status_rules() {
        assert_eq!(compute_batch_status(5.0, 10.0, false, 0, "available"), "available");
        assert_eq!(compute_batch_status(2.0, 10.0, false, 0, "available"), "low_stock");
        assert_eq!(compute_batch_status(0.0005, 10.0, false, 0, "low_stock"), "depleted");
        assert_eq!(compute_batch_status(3.0, 10.0, true, 0, "available"), "depleted");
        assert_eq!(compute_batch_status(3.0, 10.0, false, 0, "expired"), "expired");
    }

    #[test]
    fn low_stock_percent_parsing() {
        assert_eq!(parse_low_stock_percent(None), DEFAULT_LOW_STOCK_PERCENT);
        assert_eq!(parse_low_stock_percent(Some("10")), 10.0);
        assert_eq!(parse_low_stock_percent(Some(" 12.5 % ")), 12.5);
        assert_eq!(parse_low_stock_percent(Some("0")), DEFAULT_LOW_STOCK_PERCENT);
        assert_eq!(parse_low_stock_percent(Some("100")), DEFAULT_LOW_STOCK_PERCENT);
        assert_eq!(parse_low_stock_percent(Some("abc")), DEFAULT_LOW_STOCK_PERCENT);
    }

    #[tokio::test]
    async fn sync_low_stock_moves_only_available_and_low_stock() {
        let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query(
            "CREATE TABLE batches (id TEXT, quantity REAL, original_quantity REAL, \
             status TEXT, deleted_at TEXT)",
        ).execute(&pool).await.unwrap();
        for (id, q, o, st) in [
            ("a", 1.0, 10.0, "available"),   // 10% -> low_stock
            ("b", 9.0, 10.0, "low_stock"),   // 90% -> available
            ("c", 1.0, 10.0, "expired"),     // untouched
            ("d", 1.0, 10.0, "in_use"),      // untouched
            ("e", 5.0, 10.0, "available"),   // 50% stays
        ] {
            sqlx::query("INSERT INTO batches VALUES (?, ?, ?, ?, NULL)")
                .bind(id).bind(q).bind(o).bind(st)
                .execute(&pool).await.unwrap();
        }
        assert_eq!(sync_low_stock_statuses(&pool).await.unwrap(), 2);
        let rows: Vec<(String, String)> =
            sqlx::query_as("SELECT id, status FROM batches ORDER BY id")
                .fetch_all(&pool).await.unwrap();
        let st: Vec<&str> = rows.iter().map(|(_, s)| s.as_str()).collect();
        assert_eq!(st, ["low_stock", "available", "expired", "in_use", "available"]);
    }
}
