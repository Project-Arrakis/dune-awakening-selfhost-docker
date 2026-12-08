import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { validateVehicleTemplate } from "../src/runner.js";

const here = dirname(fileURLToPath(import.meta.url));
const vehicles = JSON.parse(readFileSync(resolve(here, "../../../runtime/data/admin-vehicles.json"), "utf8"));
const byId = new Map(vehicles.map((vehicle) => [vehicle.id, vehicle]));

test("game 1.6.0 Polar templates are offered for the five vehicles that gained one", () => {
  for (const id of ["Sandbike", "Buggy", "OrnithopterLight", "OrnithopterMedium", "OrnithopterTransport"]) {
    assert.ok(byId.get(id)?.templates.includes("T6_Polar"), `${id} should offer T6_Polar`);
  }
});

test("the water container vehicle is in the spawn catalog like the plain container vehicle", () => {
  const water = byId.get("WaterContainerVehicle");
  assert.ok(water, "WaterContainerVehicle missing");
  assert.deepEqual(water.templates, ["Container"]);
  assert.match(water.actor_class, /BP_WaterContainerVehicle\.BP_WaterContainerVehicle_C$/);
});

test("every catalogued template is one the spawn route accepts", () => {
  for (const vehicle of vehicles) {
    assert.ok(vehicle.templates.length > 0, `${vehicle.id} has no templates`);
    for (const template of vehicle.templates) assert.equal(validateVehicleTemplate(template), template, `${vehicle.id}: ${template}`);
  }
});

// The game's tread wheel row spells its Polar template "T&_Polar" (a typo in the
// shipped table). The spawn route rejects "&" on purpose, so the template is left
// out rather than loosening the validator. If Funcom corrects the key, add it here.
test("the tread wheel does not list the mistyped T&_Polar template", () => {
  const treadWheel = byId.get("TreadWheel");
  assert.ok(treadWheel, "TreadWheel missing from the vehicle catalog");
  assert.ok(!treadWheel.templates.some((template) => template.includes("&")));
  assert.throws(() => validateVehicleTemplate("T&_Polar"), /Invalid vehicle template/);
});

// Variants are catalogue names that spawn their base game template and then swap parts.
// Every part must be a real item in the item catalog, and the module commands file must
// hold both commands the swap uses.
test("spawn variants point at a listed base template and real parts", () => {
  const items = new Set(JSON.parse(readFileSync(resolve(here, "../../../runtime/data/admin-items.json"), "utf8")).map((item) => item.id));
  const names = [];
  for (const vehicle of vehicles) {
    for (const [name, variant] of Object.entries(vehicle.variants || {})) {
      names.push(name);
      assert.ok(vehicle.templates.includes(name), `${vehicle.id}: ${name} is not listed as a template`);
      assert.ok(vehicle.templates.includes(variant.base), `${vehicle.id}: ${name} base ${variant.base} is not listed`);
      assert.ok(variant.swaps.length > 0, `${vehicle.id}: ${name} has no swaps`);
      for (const swap of variant.swaps) {
        for (const part of [swap.remove, swap.add]) {
          assert.ok(items.has(part), `${vehicle.id}: ${name} uses unknown part ${part}`);
          assert.equal(validateVehicleTemplate(part), part);
        }
        assert.match(swap.slot, /^[A-Za-z0-9]+$/);
      }
    }
  }
  assert.deepEqual(names.sort(), ["T6_Polar_Breakrunner", "T6_Polar_Stormrider", "T6_Polar_Storage"]);
});

test("the module command file names both commands and only known placeholders", () => {
  const config = JSON.parse(readFileSync(resolve(here, "../../../runtime/data/vehicle-module-commands.json"), "utf8"));
  assert.equal(config.remove.command, "RemoveModuleFromVehicle");
  assert.equal(config.add.command, "AddModuleToVehicle");
  for (const step of [config.remove, config.add]) {
    for (const value of Object.values(step.args)) {
      for (const placeholder of String(value).match(/\{[^}]*\}/g) || []) {
        assert.ok(["{vehicle_id}", "{module}", "{slot}"].includes(placeholder), placeholder);
      }
    }
  }
});
