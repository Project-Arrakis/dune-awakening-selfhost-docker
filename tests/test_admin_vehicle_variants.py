"""Spawn variants: a catalogue name spawns its game template, then swaps parts.

Fake publisher only; nothing here reaches a broker, a database or a game server.
"""
from pathlib import Path
import json
import shlex
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[1]
SOURCE = (ROOT / "runtime/scripts/admin-tools.sh").read_text()
FUNCTIONS = (
    SOURCE.split('cmd="${1:-help}"', 1)[0]
    .replace('cd "$(dirname "$0")/../.."', "cd " + shlex.quote(str(ROOT)), 1)
    # The Tank filter needs a running stack; the variant logic does not.
    .replace('"$(runtime/scripts/experimental-tanks.sh catalog "$VEHICLES_FILE")"', '"$(cat "$VEHICLES_FILE")"')
)
CATALOG = json.loads((ROOT / "runtime/data/admin-vehicles.json").read_text())
FAKES = r"""
sleep() { :; }
resolve_player_id() { printf 'synthetic'; }
vehicle_max_id() { printf '5'; }
publish_player_command() { local c="$1"; shift 3; printf 'PUBLISH %s' "$c"; printf ' %s' "$@"; printf '\n'; }
"""


class VehicleVariantTests(unittest.TestCase):
    def run_shell(self, body):
        return subprocess.run(["bash", "-s"], input=FUNCTIONS + FAKES + body,
                              text=True, capture_output=True, cwd=ROOT, timeout=20)

    def test_catalog_variants_are_consistent(self):
        found = 0
        for vehicle in CATALOG:
            for name, variant in (vehicle.get("variants") or {}).items():
                found += 1
                self.assertIn(name, vehicle["templates"])
                self.assertIn(variant["base"], vehicle["templates"])
                self.assertNotIn(variant["base"], vehicle.get("variants") or {})
                self.assertTrue(variant["swaps"])
        self.assertEqual(found, 3)

    def test_variant_resolves_to_base_template_and_swaps(self):
        result = self.run_shell("resolve_vehicle OrnithopterLight t6_polar_stormrider")
        self.assertEqual(result.returncode, 0, result.stderr)
        row = json.loads(result.stdout)
        self.assertEqual(row["template"], "T6_Polar_Stormrider")
        self.assertEqual(row["spawn_template"], "T6_Polar")
        self.assertEqual(row["swaps"], [{
            "slot": "UtilitySlot1",
            "remove": "OrnithopterLightLauncher_6",
            "add": "OrnithopterLightBoost_Unique_LessHeat_6",
        }])

    def test_plain_template_has_no_swaps(self):
        result = self.run_shell("resolve_vehicle OrnithopterLight T6_Polar")
        self.assertEqual(result.returncode, 0, result.stderr)
        row = json.loads(result.stdout)
        self.assertEqual((row["template"], row["spawn_template"], row["swaps"]), ("T6_Polar", "T6_Polar", []))

    def test_dry_run_spawns_base_template_then_swaps_each_part(self):
        result = self.run_shell("DUNE_ADMIN_DRY_RUN=1 spawn_vehicle_at_command p Buggy T6_Polar_Breakrunner 1 2 3")
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = [line for line in result.stdout.splitlines() if line.startswith("PUBLISH")]
        self.assertEqual([line.split()[1] for line in lines],
                         ["SpawnVehicleAt", "RemoveModuleFromVehicle", "AddModuleToVehicle",
                          "RemoveModuleFromVehicle", "AddModuleToVehicle"])
        self.assertIn("TemplateName=T6_Polar=string", lines[0])
        self.assertNotIn("Breakrunner", lines[0])
        self.assertIn("ModuleName=BuggyEngine_6=string", lines[1])
        self.assertIn("ModuleName=BuggyEngine_Unique_Topspeed_6=string", lines[2])
        self.assertIn("ModuleName=BuggyInventory_5=string", lines[3])
        self.assertIn("ModuleName=BuggyInventory_Unique_Capacity_06=string", lines[4])
        self.assertIn("VehicleId=<new-vehicle-id>=string", lines[1])

    def test_swaps_use_the_new_vehicle_id(self):
        result = self.run_shell("""
repair_spawned_vehicle_permissions() { SPAWNED_VEHICLE_ID=777; }
spawn_vehicle_at_command p OrnithopterMedium T6_Polar_Storage 1 2 3
""")
        self.assertEqual(result.returncode, 0, result.stderr)
        swaps = [line for line in result.stdout.splitlines() if "ModuleFromVehicle" in line or "ModuleToVehicle" in line]
        self.assertEqual(len(swaps), 2)
        for line in swaps:
            self.assertIn("VehicleId=777=string", line)
            self.assertIn("SlotName=UtilitySlot2=string", line)
        self.assertIn("ModuleName=OrnithopterMediumLauncher_6=string", swaps[0])
        self.assertIn("ModuleName=OrnithopterMediumInventory_5=string", swaps[1])

    def test_lost_vehicle_swaps_nothing_and_fails(self):
        result = self.run_shell("""
repair_spawned_vehicle_permissions() { SPAWNED_VEHICLE_ID=""; }
spawn_vehicle_at_command p OrnithopterLight T6_Polar_Stormrider 1 2 3
""")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("parts were not swapped", result.stderr)
        self.assertNotIn("ModuleFromVehicle", result.stdout)

    def test_plain_spawn_publishes_only_the_spawn(self):
        result = self.run_shell("""
repair_spawned_vehicle_permissions() { SPAWNED_VEHICLE_ID=9; }
spawn_vehicle_at_command p OrnithopterLight T6_Polar 1 2 3
""")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len([l for l in result.stdout.splitlines() if l.startswith("PUBLISH")]), 1)


if __name__ == "__main__":
    unittest.main()
