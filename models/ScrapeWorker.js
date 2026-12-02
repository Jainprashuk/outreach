const mongoose = require('mongoose');

// Per-user heartbeat for the worker process on the Mac. Written on every
// /api/scrapes/claim; read by /api/scrapes/status so the portal can say
// "ready", "your Mac is asleep", or "log back into LinkedIn" *before* you
// trigger a run rather than after one fails.
//
// Its own collection rather than fields on Settings, for the same reason
// JobBoard is: per-poll writes would race the resume Buffer in that singleton.
const scrapeWorkerSchema = new mongoose.Schema({
  userId:           { type: mongoose.Schema.Types.ObjectId, ref: 'User', index: true, default: null },
  lastSeenAt:       { type: Date, default: null },
  host:             { type: String, default: '' },
  chromeUp:         { type: Boolean, default: false },
  linkedinLoggedIn: { type: Boolean, default: false },
  // The worker's own browser screen, when it runs on the cloud VM (cw-li sets
  // SCREEN_URL). Empty for a worker on a Mac. The Leads page links to it so a
  // logged-out LinkedIn can be fixed from the portal.
  screenUrl:        { type: String, default: '' },
  // Parsed from the worker's `pmset -g sched`, so an offline-worker message can
  // name the time the Mac will next wake instead of saying "eventually".
  nextWakeAt:       { type: Date, default: null },
  // The worker's config.json query list, so the portal can offer it without
  // reaching into the scraper repo.
  defaultQueries:   { type: [String], default: [] },
  // Set to now + 7d when a run exits 2 (LinkedIn checkpoint). While this is in
  // the future neither the button nor the schedule may start a run.
  blockedUntil:     { type: Date, default: null },
  blockedReason:    { type: String, default: '' },
}, { timestamps: true });

scrapeWorkerSchema.statics.getForUser = async function (userId) {
  let doc = await this.findOne({ userId });
  if (!doc) doc = await this.create({ userId });
  return doc;
};

scrapeWorkerSchema.set('toJSON', {
  transform: (doc, ret) => {
    ret.id = ret._id.toString();
    delete ret._id;
    delete ret.__v;
    return ret;
  }
});

module.exports = mongoose.model('ScrapeWorker', scrapeWorkerSchema);
