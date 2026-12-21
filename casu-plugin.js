/** vendored casu plug-in for player + player-api + player-api-preview + player-prod: declares local facts only; casu declares policy/gates. generated 2026-12-20 from deploy-budget registry + repo listing (doctor debt batch); type is casu inference, correct it here if wrong. */
export default {
  "project": "player",
  "projects": [
    "player",
    "player-api",
    "player-api-preview",
    "player-prod"
  ],
  "type": "service",
  "tier": "personal-canonical",
  "traits": [],
  "workpaths": [
    "doctor-core",
    "deploy-routes"
  ],
  "kb": [
    "deploy",
    "manifest",
    "vercel-exit"
  ],
  "doctorChecks": [
    "index",
    "docs",
    "tests",
    "plugin",
    "git-enrollment",
    "discord-git-logging"
  ],
  "locations": {
    "index": "index.md",
    "plugin": "casu-plugin.js",
    "readme": "README.md",
    "docs": "docs/",
    "tests": "tests/"
  },
  "hosts": {
    "player": {
      "canonical": "tunes.casuconsulto.click",
      "preview": "tunes.preview.casuconsulto.click"
    },
    "player-api": {
      "canonical": "api.casuconsulto.click",
      "preview": "player.preview.casuconsulto.click"
    },
    "player-api-preview": {
      "canonical": "api.casuconsulto.click",
      "preview": "api.casuconsulto.click"
    },
    "player-prod": {
      "canonical": "tunes.casuconsulto.click",
      "preview": "tunes-prod.preview.casuconsulto.click"
    }
  },
  "channels": [
    "preview"
  ],
  "preview_mode": "service",
  "rollback": "casu deploy rollback <project> preview (previous known-good, new token); canonical: switch back / previous bundle (casu kb rollback)"
};
