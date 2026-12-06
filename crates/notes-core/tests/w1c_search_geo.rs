use notes_core::{
    geometry::{fit, WorkArea},
    search::extract_tags,
    Geometry,
};
use std::time::{Duration, Instant};

#[test]
fn dense_tags_finish_within_the_reader_budget() {
    let text = "\"#a\",".repeat(40_000);
    let start = Instant::now();
    let tags = extract_tags(&text);
    let elapsed = start.elapsed();
    assert_eq!(tags, ["a"]);
    eprintln!("200 KB tag extraction: {elapsed:?}");
    assert!(elapsed < Duration::from_millis(50), "{elapsed:?}");
}

#[test]
fn scheme_context_tracks_raw_source_through_code_and_unicode_space() {
    assert_eq!(
        extract_tags("a://b(#skip)\u{2003}「#一」\u{a0}`a://b`(#skip) https://x` `(#two) ](#skip)"),
        ["一", "two"]
    );
    assert_eq!(
        extract_tags("` (#one) `` #hidden `` (#two)"),
        ["one", "two"]
    );
}

fn window() -> Geometry {
    Geometry {
        x: 120,
        y: -40,
        width: 440.0,
        height: 560.0,
    }
}

fn bounds(g: &Geometry) -> (i32, i32, f64, f64) {
    (g.x, g.y, g.width, g.height)
}

const PRIMARY: WorkArea = WorkArea {
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    scale: 1.0,
};

#[test]
fn invalid_displays_are_skipped_even_when_listed_first() {
    for (width, height, scale) in [
        (0, 0, 1.0),
        (0, 1080, 1.0),
        (1920, 0, 1.0),
        (1920, 1080, f64::NAN),
        (1920, 1080, f64::INFINITY),
        (1920, 1080, 0.0),
        (1920, 1080, -1.0),
    ] {
        let invalid = WorkArea {
            width,
            height,
            scale,
            ..PRIMARY
        };
        let g = window();
        assert_eq!(bounds(&fit(&g, &[invalid])), bounds(&g));
        assert_eq!(
            bounds(&fit(&g, &[invalid, PRIMARY])),
            (120, 0, 440.0, 560.0)
        );
    }
    let invalid = Geometry {
        width: f64::NAN,
        height: -1.0,
        ..window()
    };
    let g = fit(&invalid, &[]);
    assert!(g.width.is_finite() && g.height.is_finite() && g.width > 0.0 && g.height > 0.0);
}

#[test]
fn extreme_coordinates_clamp_without_wrapping_or_losing_large_offsets() {
    let area = WorkArea {
        x: i32::MAX - 10,
        y: i32::MIN,
        width: 2000,
        height: u32::MAX,
        ..PRIMARY
    };
    for (position, expected) in [
        (i32::MAX, (i32::MAX, i32::MAX - 560)),
        (i32::MIN, (area.x, area.y)),
    ] {
        let g = Geometry {
            x: position,
            y: position,
            ..window()
        };
        let target = fit(&g, &[area]);
        assert_eq!((target.x, target.y), expected);
    }
}

#[test]
fn moving_between_scales_fits_in_target_physical_pixels() {
    let second = WorkArea {
        x: -800,
        y: -100,
        width: 800,
        height: 600,
        scale: 2.0,
    };
    let g = Geometry {
        x: -750,
        y: -50,
        ..window()
    };
    let target = fit(&g, &[PRIMARY, second]);
    assert_eq!(bounds(&target), (-800, -100, 400.0, 300.0));
    assert_eq!(bounds(&fit(&target, &[PRIMARY])), (0, 0, 400.0, 320.0));
}
