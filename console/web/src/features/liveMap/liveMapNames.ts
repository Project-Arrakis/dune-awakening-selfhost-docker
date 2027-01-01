import type { LiveMapMarker } from "../../api/liveMap";

// What markers are called, for the Live Map and for the Kynes map that can take its place.

// Layer sub-type labels come straight off the game's blueprint names
// ("ContainerVehicle", "BeneGesserit", "TradingPost") with no natural word
// spacing. Insert a space at each lower/digit -> upper word boundary
// (and turn underscores into spaces) purely for legend/settings display --
// the raw subtype string is still what's used for the checkbox key, CSS
// class, and filter state.
export function spaceWords(text: string) {
  return text.replaceAll("_", " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/\s+/g, " ").trim();
}

export function friendlyMarkerName(marker: LiveMapMarker) {
  if (marker.subtypeLabel) return String(marker.subtypeLabel);
  const raw = String(marker.name || marker.id || marker.type || "Marker");
  const normalized = raw.toLowerCase();
  if (/ornithopter.*light|light.*ornithopter/.test(normalized)) return "Light Ornithopter";
  if (/ornithopter.*medium|medium.*ornithopter/.test(normalized)) return "Medium Ornithopter";
  if (/ornithopter.*transport|transport.*ornithopter/.test(normalized)) return "Transport Ornithopter";
  if (/sandbike/.test(normalized)) return "Sandbike";
  if (/buggy/.test(normalized)) return "Buggy";
  if (/tank/.test(normalized)) return "Tank";
  if (/sandcrawler/.test(normalized)) return "Sandcrawler";
  if (/treadwheel/.test(normalized)) return "Treadwheel";
  // House Representative / Trainer names are the category prefix and the
  // specific name run together with no separator ("HouseRepresentativeVernius",
  // "TrainerBeneGesserit") -- the category is already shown as its own
  // subtitle line below the name, so drop the prefix rather than repeat it.
  const categoryPrefixMatch = raw.match(/^(HouseRepresentative|Trainer)(.+)$/i);
  if (categoryPrefixMatch) return spaceWords(categoryPrefixMatch[2]);
  return raw.replace(/^\/Game\/.*\//, "").replace(/^BP_/, "").replace(/_C$/, "").replaceAll("_", " ");
}
