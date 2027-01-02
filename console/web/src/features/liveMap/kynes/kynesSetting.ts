// Whether the server has the optional Kynes map switched on (DUNE_KYNES_MAP=1, docs/console/kynes-map.md). Read once from
// GET /api/auth/state when the page loads, like the ports in api/serverPorts.ts. Off until the server says otherwise.
let enabled = false;

export function setKynesMapEnabled(value: unknown) {
  enabled = value === true;
}

export const kynesMapEnabled = () => enabled;
