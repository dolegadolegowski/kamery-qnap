from pathlib import Path

STYLESHEET = Path(__file__).parents[2] / "frontend" / "src" / "styles.css"


def test_camera_wall_uses_desktop_tablet_and_phone_columns() -> None:
    css = STYLESHEET.read_text(encoding="utf-8")

    assert "grid-template-columns: repeat(3, minmax(0, 1fr));" in css
    assert """@media (max-width: 64rem) {
  .camera-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}""" in css
    assert """@media (max-width: 52rem) {
  .camera-grid {
    grid-template-columns: 1fr;
  }""" in css


def test_camera_wall_has_no_gaps_between_streams() -> None:
    css = STYLESHEET.read_text(encoding="utf-8")

    camera_grid = css.split(".camera-grid {", maxsplit=1)[1].split("}", maxsplit=1)[0]
    assert "gap: 0;" in camera_grid
