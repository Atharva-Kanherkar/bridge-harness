//! Input over a live session. Each returns false when the session cannot
//! take it, so the caller can use `adb shell input` instead.

use std::sync::PoisonError;
use std::time::{Duration, Instant};

use super::control::{self, Touch};
use super::session::Session;
use crate::devices::android::input::keycode;
use crate::devices::{DeviceError, DeviceErrorCode, Point, Result};

const GESTURE: Duration = Duration::from_millis(300);
const STEP: Duration = Duration::from_millis(16);
/// An app reads the clipboard only when it handles the paste key, so the next
/// clipboard write waits. Orca saw repeated letters at 60 ms on Android 15.
const PASTE_SETTLE: Duration = Duration::from_millis(200);

/// One live finger event from the pane.
pub fn finger(session: &Session, action: Touch, at: Point) -> bool {
    session.size().is_some_and(|size| session.send(&control::touch(action, at.to_pixels(size), size)))
}

/// Follow the whole path at a steady pace; one point is a tap.
pub fn gesture(session: &Session, points: &[Point]) -> bool {
    let _whole = session.input.lock().unwrap_or_else(PoisonError::into_inner);
    let path = samples(points);
    let (Some(first), Some(last)) = (path.first(), path.last()) else { return true };
    if !finger(session, Touch::Down, *first) {
        return false;
    }
    for at in &path[1..] {
        std::thread::sleep(STEP);
        if !finger(session, Touch::Move, *at) {
            return false;
        }
    }
    finger(session, Touch::Up, *last)
}

/// Subdivide a sparse path, so the finger moves instead of jumping.
fn samples(points: &[Point]) -> Vec<Point> {
    let Some(first) = points.first() else { return Vec::new() };
    let segments = points.len().saturating_sub(1).max(1);
    let steps = GESTURE.as_millis().div_ceil(STEP.as_millis() * segments as u128).max(1) as u32;
    let between = points.windows(2).flat_map(|pair| {
        let (from, to) = (pair[0], pair[1]);
        (1..=steps).map(move |step| {
            let t = f64::from(step) / f64::from(steps);
            Point { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t }
        })
    });
    std::iter::once(*first).chain(between).collect()
}

pub fn press(session: &Session, name: &str) -> Result<bool> {
    let code = keycode(name)?;
    let _whole = session.input.lock().unwrap_or_else(PoisonError::into_inner);
    Ok(press_code(session, code))
}

fn press_code(session: &Session, code: i32) -> bool {
    session.send(&control::key(true, code, 0)) && session.send(&control::key(false, code, 0))
}

/// Plain keyboard text is typed, which works everywhere. Other text goes
/// through the device clipboard, with its last line breaks as Enter.
pub fn type_text(session: &Session, text: &str) -> Result<bool> {
    let text = text.replace('\r', "");
    let mut next_paste = session.input.lock().unwrap_or_else(PoisonError::into_inner);
    if text.chars().all(is_us_keyboard) {
        return Ok(control::text(&text).iter().all(|message| session.send(message)));
    }
    let body = text.trim_end_matches('\n');
    let enters = text.len() - body.len();
    let paste = control::paste(body).ok_or_else(|| DeviceError::new(DeviceErrorCode::Unsupported, "That text is too long to type in one go."))?;
    if let Some(at) = *next_paste {
        std::thread::sleep(at.saturating_duration_since(Instant::now()));
    }
    let sent = session.send(&paste) && (0..enters).all(|_| press_code(session, 66));
    *next_paste = Some(Instant::now() + PASTE_SETTLE);
    Ok(sent)
}

fn is_us_keyboard(character: char) -> bool {
    matches!(character, ' '..='~' | '\n' | '\t')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_swipe_is_a_steady_path_through_every_point() {
        let path = samples(&[Point { x: 0.0, y: 0.0 }, Point { x: 1.0, y: 0.0 }, Point { x: 1.0, y: 1.0 }]);
        assert_eq!((path.len(), path[0], *path.last().unwrap()), (21, Point { x: 0.0, y: 0.0 }, Point { x: 1.0, y: 1.0 }));
        assert!(path.contains(&Point { x: 1.0, y: 0.0 }));
        assert!(path.windows(2).all(|pair| (pair[0].x - pair[1].x).abs() + (pair[0].y - pair[1].y).abs() < 0.11));
    }

    #[test]
    fn one_point_is_a_tap() {
        assert_eq!(samples(&[Point { x: 0.5, y: 0.5 }]).len(), 1);
        assert!(samples(&[]).is_empty());
    }
}
