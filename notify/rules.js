// Publishes firestore.rules to the live database. Runs from GitHub Actions when firestore.rules changes.
const fs = require("fs");
const admin = require("firebase-admin");
if (!process.env.FIREBASE_SA) { console.log("FIREBASE_SA secret is not set."); process.exit(1); }
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SA)) });
const src = fs.readFileSync(require("path").join(__dirname, "..", "firestore.rules"), "utf8");
admin.securityRules().releaseFirestoreRulesetFromSource(src)
  .then(r => console.log(`Rules published: ${r.name} (${r.createTime})`))
  .catch(e => { console.log("Could not publish rules:", e.code || "", e.message); process.exit(1); });
