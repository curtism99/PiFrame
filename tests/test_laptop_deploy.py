"""Exercise rendered laptop desktop setup without touching any real display or host."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from jinja2 import Environment, StrictUndefined
import yaml

ROOT = Path(__file__).resolve().parents[1]
ROLE = ROOT / "ansible/roles/pi_picture_kiosk"


class LaptopDeploymentTests(unittest.TestCase):
    def setUp(self):
        self.jinja = Environment(undefined=StrictUndefined, keep_trailing_newline=True)
        self.jinja.filters["bool"] = bool
        self.variables = yaml.safe_load((ROOT / "ansible/group_vars/frames.example.yml").read_text())
        self.variables.update(yaml.safe_load((ROOT / "ansible/livingroom.example.yml").read_text()))
        self.variables["ansible_user"] = "curtis"

    def render(self, name, **overrides):
        return self.jinja.from_string((ROLE / "templates" / name).read_text()).render(**(self.variables | overrides))

    def test_radar_slideshow_defaults_and_per_frame_overrides(self):
        default = json.loads(self.render("config.json.j2"))["slideshow"]["radar"]
        self.assertEqual(default, {"enabled": True, "state": "KS", "interval_seconds": 180, "duration_seconds": 40,
                                   "history_minutes": 180, "forecast_minutes": 180,
                                   "history_step_minutes": 15, "forecast_step_minutes": 15})
        custom = json.loads(self.render("config.json.j2", frame_radar_enabled=False, frame_radar_state="OR",
                                        frame_radar_interval_seconds=240, frame_radar_duration_seconds=25,
                                        frame_radar_history_minutes=120, frame_radar_forecast_minutes=60,
                                        frame_radar_history_step_minutes=10, frame_radar_forecast_step_minutes=30))
        self.assertEqual(custom["slideshow"]["radar"],
                         {"enabled": False, "state": "OR", "interval_seconds": 240, "duration_seconds": 25,
                          "history_minutes": 120, "forecast_minutes": 60,
                          "history_step_minutes": 10, "forecast_step_minutes": 30})

    def run_desktop(self, outputs, fail_external=False, preferred="auto", existing=False,
                    display_state=None, fail_preferred=False):
        with tempfile.TemporaryDirectory(prefix="piframe desktop fixture ") as temp:
            directory = Path(temp)
            bin_dir = directory / "bin"
            bin_dir.mkdir()
            log = directory / "calls.jsonl"
            fixture = directory / "outputs"
            fixture.write_text(outputs)
            state_file = directory / "display.json"
            state_file.write_text(json.dumps(display_state or {}))
            stub = '''#!/usr/bin/env python3
import json, os, pathlib, sys
name = pathlib.Path(sys.argv[0]).name
args = sys.argv[1:]
with open(os.environ['FIXTURE_LOG'], 'a') as log:
    log.write(json.dumps([name, *args]) + '\\n')
if name == 'xrandr' and args == ['--query']:
    print(pathlib.Path(os.environ['FIXTURE_OUTPUTS']).read_text())
if name == 'xrandr' and '--auto' in args and os.environ['FIXTURE_FAIL_EXTERNAL'] == '1':
    sys.exit(1)
if name == 'xrandr' and '--preferred' in args and os.environ['FIXTURE_FAIL_PREFERRED'] == '1':
    sys.exit(1)
if name == 'xrandr' and '--output' in args:
    path = pathlib.Path(os.environ['FIXTURE_STATE'])
    state = json.loads(path.read_text())
    if state:
        if '--auto' in args and not state['active']:
            state.update(active=True, mode=state['preferred_mode'])
        if '--preferred' in args:
            state['mode'] = state['preferred_mode']
        for flag, key in [('--pos', 'position'), ('--scale', 'scale'), ('--panning', 'panning')]:
            if flag in args:
                state[key] = args[args.index(flag) + 1]
        if '--primary' in args:
            state['primary'] = args[args.index('--output') + 1]
        if '--off' in args:
            state['internal_on'] = False
        path.write_text(json.dumps(state))
if name == 'xfconf-query' and '-s' not in args:
    sys.exit(0 if os.environ['FIXTURE_EXISTING'] == '1' else 1)
'''
            for command in ["xrandr", "xset", "xfconf-query", "sleep"]:
                path = bin_dir / command
                path.write_text(stub)
                path.chmod(0o755)
            script = directory / "desktop.sh"
            script.write_text(self.render("configure-xfce-kiosk.sh.j2", frame_external_display_output=preferred))
            environment = dict(os.environ, PATH=f"{bin_dir}:{os.environ['PATH']}", DISPLAY=":fixture",
                               FIXTURE_LOG=str(log), FIXTURE_OUTPUTS=str(fixture),
                               FIXTURE_FAIL_EXTERNAL=str(int(fail_external)), FIXTURE_EXISTING=str(int(existing)),
                               FIXTURE_STATE=str(state_file), FIXTURE_FAIL_PREFERRED=str(int(fail_preferred)))
            result = subprocess.run(["bash", str(script)], env=environment, capture_output=True, text=True, timeout=15)
            calls = [json.loads(line) for line in log.read_text().splitlines()]
            if display_state is not None:
                display_state.update(json.loads(state_file.read_text()))
            return result, calls

    def test_connected_external_is_activated_before_internal_panel_is_disabled(self):
        result, calls = self.run_desktop("eDP-1 connected primary\nHDMI-1 connected\nDP-1 disconnected\n")
        self.assertEqual(result.returncode, 0, result.stderr)
        external = ["xrandr", "--output", "HDMI-1", "--preferred", "--primary",
                    "--pos", "0x0", "--scale", "1x1", "--panning", "0x0"]
        internal = ["xrandr", "--output", "eDP-1", "--off"]
        self.assertLess(calls.index(["xrandr", "--output", "HDMI-1", "--auto"]), calls.index(external))
        self.assertLess(calls.index(external), calls.index(internal))

    def test_active_mirrored_output_is_reset_to_native_resolution_and_viewport(self):
        state = dict(active=True, mode="1366x768", preferred_mode="1920x1080",
                     position="1366x0", scale="0.711x0.711", panning="1366x768",
                     primary="eDP-1", internal_on=True)
        result, _ = self.run_desktop("eDP-1 connected primary\nHDMI-1 connected\n", display_state=state)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(state['mode'], "1920x1080")
        self.assertEqual(state['primary'], "HDMI-1")
        self.assertEqual(state['position'], "0x0")
        self.assertEqual(state['scale'], "1x1")
        self.assertEqual(state['panning'], "0x0")
        self.assertFalse(state['internal_on'])

    def test_preferred_mode_failure_keeps_internal_panel_enabled(self):
        result, calls = self.run_desktop("eDP-1 connected\nHDMI-1 connected\n", fail_preferred=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(["xrandr", "--output", "HDMI-1", "--auto"], calls)
        self.assertFalse(any(call[0] == "xrandr" and "--off" in call for call in calls))

    def test_no_external_or_ambiguous_external_never_disables_panel(self):
        for outputs in ["eDP-1 connected primary\nHDMI-1 disconnected\n",
                        "eDP-1 connected\nHDMI-1 connected\nDP-1 connected\n"]:
            with self.subTest(outputs=outputs):
                result, calls = self.run_desktop(outputs)
                self.assertEqual(result.returncode, 0)
                self.assertFalse(any(call[0] == "xrandr" and "--off" in call for call in calls))
                self.assertIn("keeping existing display layout", result.stdout)

    def test_failed_activation_never_disables_internal_panel(self):
        result, calls = self.run_desktop("eDP-1 connected\nHDMI-1 connected\n", fail_external=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any(call[0] == "xrandr" and "--off" in call for call in calls))

    def test_explicit_output_wins_over_multiple_external_candidates(self):
        result, calls = self.run_desktop("eDP-1 connected\nHDMI-1 connected\nDP-1 connected\n", preferred="DP-1")
        self.assertEqual(result.returncode, 0)
        self.assertIn(["xrandr", "--output", "DP-1", "--auto"], calls)
        self.assertTrue(any(call[:4] == ["xrandr", "--output", "DP-1", "--preferred"] for call in calls))
        self.assertNotIn(["xrandr", "--output", "HDMI-1", "--off"], calls)

    def test_session_updates_existing_settings_and_preserves_battery_policy(self):
        result, calls = self.run_desktop("eDP-1 connected\nHDMI-1 connected\n", existing=True)
        self.assertEqual(result.returncode, 0)
        writes = [call for call in calls if call[0] == "xfconf-query" and "-s" in call]
        self.assertTrue(writes)
        self.assertTrue(all("-n" not in call for call in writes))
        self.assertFalse(any("battery" in " ".join(call) for call in writes))
        self.assertIn(["xset", "s", "off"], calls)
        self.assertIn(["xset", "-dpms"], calls)
        self.assertTrue(any("/xfce4-power-manager/logind-handle-lid-switch" in call and call[-1] == "true" for call in writes))

    def test_profiles_choose_correct_package_and_desktop_paths(self):
        packages = yaml.safe_load((ROLE / "tasks/packages.yml").read_text())
        expression = packages[0]["ansible.builtin.apt"]["name"][1]
        self.assertEqual(self.jinja.from_string(expression).render(**self.variables), "chromium")
        pi = self.variables | {"frame_kiosk_platform": "raspberry_pi"}
        self.assertEqual(self.jinja.from_string(expression).render(**pi), "chromium-browser")
        self.assertIn("configure-xfce-kiosk.sh", self.render("start-kiosk-browser.sh.j2"))
        self.assertNotIn("configure-xfce-kiosk.sh", self.render("start-kiosk-browser.sh.j2", frame_kiosk_platform="raspberry_pi"))
        self.assertIn("autologin-user=curtis", self.render("lightdm-autologin.conf.j2"))
        tasks = yaml.safe_load((ROLE / "tasks/kiosk.yml").read_text())
        pi_only = next(t for t in tasks if "raspi-config" in str(t.get("ansible.builtin.command", "")))
        self.assertIn("raspberry_pi", " ".join(pi_only["when"]))
        play = yaml.safe_load((ROOT / "ansible/deploy-livingroom.yml").read_text())[0]
        self.assertEqual(play["hosts"], "piframe-livingroom")
        self.assertEqual(self.variables["frame_target_host"], play["hosts"])

    def test_preflight_runs_before_sync_or_package_changes_and_secrets_are_protected(self):
        tasks = yaml.safe_load((ROLE / "tasks/main.yml").read_text())
        self.assertEqual(tasks[0]["import_tasks"], "platform.yml")
        tasks = yaml.safe_load((ROLE / "tasks/config.yml").read_text())
        smb = next(t for t in tasks if t.get("ansible.builtin.template", {}).get("src") == "smb-credentials.j2")
        self.assertTrue(smb["no_log"])
        self.assertFalse(smb["diff"])
        self.assertEqual(smb["ansible.builtin.template"]["mode"], "0600")
        laptop = yaml.safe_load((ROLE / "tasks/laptop.yml").read_text())
        # Configuration is applied on planned reboot; no live desktop/logind restart.
        self.assertFalse(any("ansible.builtin.systemd" in task for task in laptop))
        policy = next(t["ansible.builtin.copy"]["content"] for t in laptop if "ansible.builtin.copy" in t)
        self.assertIn("HandleLidSwitchExternalPower=ignore", policy)
        self.assertNotIn("HandleLidSwitch=", policy)

    def test_laptop_profile_rejects_accidental_office_target_before_mutations(self):
        tasks = yaml.safe_load((ROLE / "tasks/platform.yml").read_text())
        guard = next(expression for expression in tasks[0]["ansible.builtin.assert"]["that"] if "frame_target_host" in expression)
        evaluate = self.jinja.compile_expression(guard)
        self.assertFalse(evaluate(**(self.variables | {"inventory_hostname": "piframe-office"})))
        self.assertTrue(evaluate(**(self.variables | {"inventory_hostname": "piframe-livingroom"})))
        credentials = next(t for t in tasks if t["name"] == "Require private NAS credentials before changing the host")
        self.assertTrue(credentials["no_log"])

    def test_laptop_installs_and_persistently_enables_network_time_sync(self):
        tasks = yaml.safe_load((ROLE / "tasks/packages.yml").read_text())
        install = next(task for task in tasks if "systemd-timesyncd" in task.get("ansible.builtin.apt", {}).get("name", []))
        service = next(task for task in tasks if task.get("ansible.builtin.systemd", {}).get("name") == "systemd-timesyncd.service")
        self.assertTrue(service["ansible.builtin.systemd"]["enabled"])
        self.assertEqual(service["ansible.builtin.systemd"]["state"], "started")
        self.assertLess(tasks.index(install), tasks.index(service))
        for task in [install, service]:
            applies = self.jinja.compile_expression(task["when"])
            self.assertTrue(applies(frame_kiosk_platform="debian_xfce"))
            self.assertFalse(applies(frame_kiosk_platform="raspberry_pi"))


if __name__ == "__main__":
    unittest.main()
