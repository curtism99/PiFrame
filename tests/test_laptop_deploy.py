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

    def run_desktop(self, outputs, fail_external=False, preferred="auto", existing=False):
        with tempfile.TemporaryDirectory(prefix="piframe desktop fixture ") as temp:
            directory = Path(temp)
            bin_dir = directory / "bin"
            bin_dir.mkdir()
            log = directory / "calls.jsonl"
            fixture = directory / "outputs"
            fixture.write_text(outputs)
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
                               FIXTURE_FAIL_EXTERNAL=str(int(fail_external)), FIXTURE_EXISTING=str(int(existing)))
            result = subprocess.run(["bash", str(script)], env=environment, capture_output=True, text=True, timeout=15)
            calls = [json.loads(line) for line in log.read_text().splitlines()]
            return result, calls

    def test_connected_external_is_activated_before_internal_panel_is_disabled(self):
        result, calls = self.run_desktop("eDP-1 connected primary\nHDMI-1 connected\nDP-1 disconnected\n")
        self.assertEqual(result.returncode, 0, result.stderr)
        external = ["xrandr", "--output", "HDMI-1", "--auto", "--primary"]
        internal = ["xrandr", "--output", "eDP-1", "--off"]
        self.assertLess(calls.index(external), calls.index(internal))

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
        self.assertIn(["xrandr", "--output", "DP-1", "--auto", "--primary"], calls)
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


if __name__ == "__main__":
    unittest.main()
