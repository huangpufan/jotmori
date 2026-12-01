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
    let valid = monitors
        .iter()
        .filter(|m| m.width > 0 && m.height > 0 && m.scale.is_finite() && m.scale > 0.0);
    let finite_size = |size: f64, default| {
        if size.is_finite() && size > 0.0 {
            size
        } else {
            default
        }
    };
    let saved_width = finite_size(g.width, 440.0);
    let saved_height = finite_size(g.height, 560.0);
    let Some(primary) = valid.clone().next() else {
        return Geometry {
            width: saved_width,
            height: saved_height,
            ..*g
        };
    };
    let area = |m: &&WorkArea| {
        let w = saved_width * m.scale;
        let h = saved_height * m.scale;
        ((g.x as f64 + w).min(m.x as f64 + m.width as f64) - (g.x as f64).max(m.x as f64)).max(0.0)
            * ((g.y as f64 + h).min(m.y as f64 + m.height as f64) - (g.y as f64).max(m.y as f64))
                .max(0.0)
    };
    let best = valid
        .max_by(|a, b| area(a).total_cmp(&area(b)))
        .unwrap_or(primary);
    let m = if area(&best) > 0.0 { best } else { primary };
    let width = saved_width.max(300.0).min(m.width as f64 / m.scale);
    let height = saved_height.max(320.0).min(m.height as f64 / m.scale);
    let clamp_axis = |pos: i32, origin: i32, pixels: u32, logical: f64| {
        let slack = (pixels as f64 - logical * m.scale).max(0.0) as i64;
        i64::from(pos).clamp(i64::from(origin), i64::from(origin) + slack) as i32
    };
    let x = clamp_axis(g.x, m.x, m.width, width);
    let y = clamp_axis(g.y, m.y, m.height, height);
    Geometry {
        x,
        y,
        width,
        height,
    }
}
