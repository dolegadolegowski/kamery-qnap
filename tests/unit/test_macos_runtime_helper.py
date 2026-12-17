from __future__ import annotations

import argparse
import json
import subprocess

import pytest

from scripts.macos_runtime_helper import ensure_egress_network, validate_target_host


@pytest.mark.parametrize("host", ["192.168.50.10", "nvr.home", "nvr-1.internal"])
def test_target_host_accepts_ip_and_safe_local_names(host):
    assert validate_target_host(host) == host


@pytest.mark.parametrize("host", ["", "rtsp://nvr.home", "user@nvr.home", "nvr/home"])
def test_target_host_rejects_urls_and_unsafe_values(host):
    with pytest.raises(argparse.ArgumentTypeError):
        validate_target_host(host)


def completed(arguments, *, stdout="", returncode=0):
    return subprocess.CompletedProcess(arguments, returncode, stdout=stdout, stderr="")


def test_reconciler_attaches_only_matching_container(monkeypatch):
    calls: list[list[str]] = []

    def fake_run(_docker_cli, arguments, *, timeout=10.0):
        calls.append(list(arguments))
        if arguments[:2] == ["network", "inspect"]:
            return completed(arguments)
        if arguments[0] == "ps":
            return completed(arguments, stdout="abcdef123456\n")
        if arguments[0] == "inspect":
            return completed(arguments, stdout=json.dumps({"service_internal": {}}))
        if arguments[:2] == ["network", "connect"]:
            return completed(arguments)
        raise AssertionError(arguments)

    monkeypatch.setattr("scripts.macos_runtime_helper.run_docker", fake_run)
    attached = ensure_egress_network(
        docker_cli="/usr/local/bin/docker",
        network="imou-camera-egress",
        project="portal-service-imou-camera-viewer",
        service="mediamtx",
    )

    assert attached is True
    assert ["network", "connect", "imou-camera-egress", "abcdef123456"] in calls


def test_reconciler_is_idempotent_when_network_is_already_attached(monkeypatch):
    def fake_run(_docker_cli, arguments, *, timeout=10.0):
        if arguments[:2] == ["network", "inspect"]:
            return completed(arguments)
        if arguments[0] == "ps":
            return completed(arguments, stdout="abcdef123456\n")
        if arguments[0] == "inspect":
            return completed(arguments, stdout=json.dumps({"imou-camera-egress": {}}))
        raise AssertionError(arguments)

    monkeypatch.setattr("scripts.macos_runtime_helper.run_docker", fake_run)
    attached = ensure_egress_network(
        docker_cli="/usr/local/bin/docker",
        network="imou-camera-egress",
        project="portal-service-imou-camera-viewer",
        service="mediamtx",
    )

    assert attached is False


def test_app_is_attached_with_its_alias(monkeypatch):
    calls: list[list[str]] = []

    def fake_run(_docker_cli, arguments, *, timeout=10.0):
        calls.append(list(arguments))
        if arguments[:2] == ["network", "inspect"]:
            return completed(arguments)
        if arguments[0] == "ps":
            return completed(arguments, stdout="abcdef123456\n")
        if arguments[0] == "inspect":
            return completed(arguments, stdout=json.dumps({"portal-ingress": {}}))
        if arguments[:2] == ["network", "connect"]:
            return completed(arguments)
        raise AssertionError(arguments)

    monkeypatch.setattr("scripts.macos_runtime_helper.run_docker", fake_run)
    assert ensure_egress_network(
        docker_cli="docker",
        network="imou-camera-egress",
        project="portal-service-imou-camera-viewer",
        service="app",
        alias="imou-camera-viewer-app",
    )
    assert [
        "network", "connect", "--alias", "imou-camera-viewer-app",
        "imou-camera-egress", "abcdef123456",
    ] in calls


def test_missing_network_is_created_with_labels_and_subnet(monkeypatch):
    calls: list[list[str]] = []

    def fake_run(_docker_cli, arguments, *, timeout=10.0):
        calls.append(list(arguments))
        if arguments[:2] == ["network", "inspect"]:
            return completed(arguments, returncode=1)
        if arguments[:2] == ["network", "create"]:
            return completed(arguments)
        if arguments[0] == "ps":
            return completed(arguments, stdout="")
        raise AssertionError(arguments)

    monkeypatch.setattr("scripts.macos_runtime_helper.run_docker", fake_run)
    ensure_egress_network(
        docker_cli="docker", network="imou-camera-egress",
        project="portal-service-imou-camera-viewer", service="mediamtx",
    )
    create = next(call for call in calls if call[:2] == ["network", "create"])
    assert "portal.purpose=camera-egress" in create and "172.27.0.0/16" in create


IMAGE_NEW = "sha256:" + "b" * 64
IMAGE_OLD = "sha256:" + "a" * 64


def gateway_docker(state):
    def fake_run(_docker_cli, arguments, *, timeout=10.0):
        state["calls"].append(list(arguments))
        if arguments[0] == "inspect" and arguments[-1] == "imou-camera-viewer-tv-gateway":
            if state.get("gateway") is None:
                return completed(arguments, returncode=1)
            return completed(arguments, stdout=state["gateway"])
        if arguments[0] == "ps":
            return completed(arguments, stdout=state.get("app_ids", "abcdef123456\n"))
        if arguments[0] == "inspect":
            return completed(arguments, stdout=state["app"])
        if arguments[0] in ("rm", "run"):
            return completed(arguments)
        raise AssertionError(arguments)

    return fake_run


def run_gateway(monkeypatch, state, **kwargs):
    from scripts.macos_runtime_helper import ensure_tv_gateway

    state.setdefault("calls", [])
    monkeypatch.setattr("scripts.macos_runtime_helper.run_docker", gateway_docker(state))
    return ensure_tv_gateway(
        docker_cli="docker", network="imou-camera-egress",
        project="portal-service-imou-camera-viewer", app_service="app", tv_port=8091,
        **kwargs,
    )


def test_gateway_starts_from_the_app_image(monkeypatch):
    state = {"app": f"{IMAGE_NEW}|1"}
    assert run_gateway(monkeypatch, state) == "started"
    run = next(call for call in state["calls"] if call[0] == "run")
    assert IMAGE_NEW in run and "0.0.0.0:8091:8091" in run
    assert "--read-only" in run and "ALL" in run and "10001:10001" in run
    assert "--no-healthcheck" in run
    assert run[-4:] == ["--listen", "0.0.0.0:8091", "--upstream", "imou-camera-viewer-app:8081"]


def test_gateway_is_left_alone_when_current(monkeypatch):
    state = {"app": f"{IMAGE_NEW}|1", "gateway": f"{IMAGE_NEW}|true"}
    assert run_gateway(monkeypatch, state) == "running"
    assert not any(call[0] in ("run", "rm") for call in state["calls"])


def test_gateway_is_recreated_after_an_app_update(monkeypatch):
    state = {"app": f"{IMAGE_NEW}|1", "gateway": f"{IMAGE_OLD}|true"}
    assert run_gateway(monkeypatch, state) == "started"
    kinds = [call[0] for call in state["calls"] if call[0] in ("rm", "run")]
    assert kinds == ["rm", "run"]


def test_gateway_waits_during_app_recreation_and_skips_old_images(monkeypatch):
    state = {"app": "", "app_ids": "", "gateway": f"{IMAGE_OLD}|true"}
    assert run_gateway(monkeypatch, state) == "running"
    state = {"app": f"{IMAGE_OLD}|<no value>", "gateway": None}
    assert run_gateway(monkeypatch, state) == "unsupported"
    assert not any(call[0] == "run" for call in state["calls"])
    state = {"app": f"{IMAGE_NEW}|1", "gateway": f"{IMAGE_NEW}|true"}
    assert run_gateway(monkeypatch, state, enabled=False) == "disabled"
    assert ["rm", "--force", "imou-camera-viewer-tv-gateway"] in state["calls"]


def test_default_services_and_mdns_argv():
    from scripts.macos_runtime_helper import MdnsAdvertiser, parse_args

    args = parse_args(["--target-host", "192.168.77.110"])
    assert args.service == ["mediamtx", "app"] and args.tv_port == 8091
    assert MdnsAdvertiser("Kamery", 8091).argv()[1:6] == [
        "-R", "Kamery", "_imoucam._tcp", "local", "8091",
    ]


def test_warning_gate_rate_limits_repeats(caplog):
    from scripts.macos_runtime_helper import WarningGate

    gate = WarningGate(repeat_seconds=600)
    assert gate.warn("docker", "down") is True
    assert gate.warn("docker", "down") is False
    assert gate.warn("docker", "other") is True
