"use strict";

// Single source of truth for weapon balance. The frontend keeps a copy in
// lib/weapons.ts. If you change numbers here, change them there too.
//
// aimRadius     – radius of the aiming circle as a fraction of the shorter
//                 side of the visible camera view (client-side hit test).
// cooldownMs    – minimum time between shots (enforced by the server).
// damage        – damage per hit zone.
// farMultiplier – applied when the target looks far away (small on screen).
const WEAPONS = {
  pistol: {
    name: "Tactical Pistol",
    cooldownMs: 400,
    damage: { head: 20, body: 12, legs: 8 },
    aimRadius: 0.07,
    farMultiplier: 1,
  },
  sniper: {
    name: "Sniper Rifle",
    cooldownMs: 1500,
    damage: { head: 60, body: 35, legs: 20 },
    aimRadius: 0.035,
    farMultiplier: 1,
  },
  shotgun: {
    name: "Combat Shotgun",
    cooldownMs: 1000,
    damage: { head: 40, body: 30, legs: 20 },
    aimRadius: 0.12,
    farMultiplier: 0.5,
  },
};

const ZONES = ["head", "body", "legs"];
const DEFAULT_WEAPON = "pistol";

module.exports = { WEAPONS, ZONES, DEFAULT_WEAPON };
