import json

import pytest

from backend.app.performance import CpuMeter, PerformanceStore


def test_default_follows_the_setting_until_somebody_chooses(tmp_path):
    path = tmp_path / "performance.json"
    store = PerformanceStore(path, default_fast=False)
    assert store.load() == "eco" and store.source == "default"
    assert json.loads(path.read_text())["mode"] == "eco"  # the hub reads it from the start
    # MOSAIC_ALWAYS_ON changed in the YAML: still nobody chose, so the default moves
    assert PerformanceStore(path, default_fast=True).load() == "fast"
    assert json.loads(path.read_text()) == {"formatVersion": 1, "mode": "fast", "source": "default"}


def test_a_choice_survives_restarts_and_beats_the_setting(tmp_path):
    path = tmp_path / "performance.json"
    store = PerformanceStore(path, default_fast=False)
    store.load()
    store.choose("fast")
    again = PerformanceStore(path, default_fast=False)
    assert again.load() == "fast" and again.source == "user"
    again.choose("eco")
    assert PerformanceStore(path, default_fast=True).load() == "eco"


@pytest.mark.parametrize("content", ["", "[]", "{", '{"mode":"turbo","source":"user"}'])
def test_a_damaged_file_means_the_default(tmp_path, content):
    path = tmp_path / "performance.json"
    path.write_text(content)
    assert PerformanceStore(path, default_fast=False).load() == "eco"


def test_a_binary_damaged_file_means_the_default(tmp_path):
    path = tmp_path / "performance.json"
    path.write_bytes(b"\xff\xfe\x80")
    assert PerformanceStore(path, default_fast=False).load() == "eco"
    assert json.loads(path.read_text())["mode"] == "eco"


def test_a_passing_read_error_keeps_the_stored_choice(tmp_path, monkeypatch):
    path = tmp_path / "performance.json"
    PerformanceStore(path, default_fast=False).choose("fast")
    with monkeypatch.context() as patch:

        def broken(*_args, **_kwargs):
            raise PermissionError(13, "denied")

        patch.setattr("pathlib.Path.read_text", broken)
        patch.setattr("pathlib.Path.read_bytes", broken)
        assert PerformanceStore(path, default_fast=False).load() == "eco"
    assert PerformanceStore(path, default_fast=False).load() == "fast"


def test_a_failed_write_changes_nothing(tmp_path, monkeypatch):
    store = PerformanceStore(tmp_path / "performance.json", default_fast=False)
    store.load()

    def full(*_args):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr("backend.app.performance.write_json_atomic", full)
    with pytest.raises(OSError):
        store.choose("fast")
    assert store.mode == "eco" and store.source == "default"


def test_cpu_meter_reports_average_cores():
    now, used = [0.0], [100.0]
    meter = CpuMeter(read=lambda: used[0], clock=lambda: now[0])
    meter.sample()
    assert meter.public() is None  # one sample says nothing
    now[0], used[0] = 1.0, 109.0
    meter.sample()
    assert meter.public() is None  # too short a window
    now[0], used[0] = 10.0, 115.0
    meter.sample()
    assert meter.public()["coresUsed"] == 1.5
    used[0], now[0] = 1.0, 20.0  # the counter went back: a new baseline, the old value stays
    meter.sample()
    assert meter.public()["coresUsed"] == 1.5


def test_cpu_meter_without_cgroup():
    meter = CpuMeter(read=lambda: None)
    meter.sample()
    assert meter.public() is None
