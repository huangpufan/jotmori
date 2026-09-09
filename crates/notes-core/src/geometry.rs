use crate::Geometry;
#[derive(Clone, Copy, Debug)]
pub struct WorkArea {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale: f64,
}

/// Position is physical; remembered size is logical. Pick the greatest overlap,
/// falling back to the primary work area after a monitor is disconnected.
pub fn fit(g: &Geometry, monitors: &[WorkArea]) -> Geometry {
    let Some(primary) = monitors.first() else {
        return g.clone();
    };
    let area = |m: &&WorkArea| {
        let w = (g.width * m.scale).max(0.0);
        let h = (g.height * m.scale).max(0.0);
        ((g.x as f64 + w).min(m.x as f64 + m.width as f64) - (g.x as f64).max(m.x as f64)).max(0.0)
            * ((g.y as f64 + h).min(m.y as f64 + m.height as f64) - (g.y as f64).max(m.y as f64))
                .max(0.0)
    };
    let best = monitors
        .iter()
        .max_by(|a, b| area(a).total_cmp(&area(b)))
        .unwrap_or(primary);
    let m = if area(&best) > 0.0 { best } else { primary };
    let width = if g.width.is_finite() { g.width } else { 440.0 }
        .max(300.0)
        .min(m.width as f64 / m.scale);
    let height = if g.height.is_finite() {
        g.height
    } else {
        560.0
    }
    .max(320.0)
    .min(m.height as f64 / m.scale);
    let x = g.x.clamp(
        m.x,
        m.x + (m.width as f64 - width * m.scale).max(0.0) as i32,
    );
    let y = g.y.clamp(
        m.y,
        m.y + (m.height as f64 - height * m.scale).max(0.0) as i32,
    );
    Geometry {
        x,
        y,
        width,
        height,
    }
}
