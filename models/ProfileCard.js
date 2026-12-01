const mongoose = require('mongoose');

// One public profile card per account: the links a recruiter would want, shown at
// /u/<handle> (routes/publicCard.js) and dropped into emails as {{profileLink}} /
// {{profileLinks}} (lib/profileCard/vars.js). See the plan in the PR for the later
// phases (sharing kit, view tracking, live stats, variants).

const linkSchema = new mongoose.Schema({
  id: { type: String, required: true },        // stable, so a later click-tracking redirect can name it
  platform: { type: String, required: true },  // lib/profileCard/platforms.js id
  label: { type: String, default: '' },        // custom label; '' = the platform's own name
  url: { type: String, required: true },       // canonical, from normalizeLink
  hidden: { type: Boolean, default: false },
  featured: { type: Boolean, default: false },
}, { _id: false });

const projectSchema = new mongoose.Schema({
  id: { type: String, required: true },
  title: { type: String, default: '' },
  blurb: { type: String, default: '' },
  url: { type: String, default: '' },
  tags: { type: [String], default: [] },
}, { _id: false });

const profileCardSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  // Lowercase [a-z0-9-], 3–30 characters; the public URL is /u/<handle>.
  handle: { type: String, required: true, lowercase: true, trim: true },
  published: { type: Boolean, default: false },
  // noindex unless the user opts in: most people don't want a search engine
  // putting their phone-number-bearing card next to their name.
  indexable: { type: Boolean, default: false },

  name: { type: String, default: '' },
  headline: { type: String, default: '' },
  location: { type: String, default: '' },
  bio: { type: String, default: '' },
  photoUrl: { type: String, default: '' },
  // An uploaded photo (the editor crops it square and shrinks it to 400×400 JPEG
  // before sending). Wins over photoUrl. Served at /u/<handle>/photo; `data` is
  // left out of every read that doesn't need it, and out of toJSON.
  photo: {
    type: new mongoose.Schema({
      data: { type: Buffer, required: true },
      contentType: { type: String, required: true },
      size: { type: Number, required: true },
      at: { type: Date, default: Date.now },
    }, { _id: false }),
    default: null,
  },
  // open | casual | closed | '' (not shown)
  status: { type: String, enum: ['open', 'casual', 'closed', ''], default: '' },
  statusNote: { type: String, default: '' },   // anything else about the search, free text
  // What recruiters screen on first. All optional; shown as chips under the status.
  jobPrefs: {
    notice: { type: String, enum: ['', 'immediate', '15', '30', '60', '90', 'serving'], default: '' },
    workModes: { type: [{ type: String, enum: ['remote', 'hybrid', 'onsite'] }], default: [] },
    relocate: { type: String, enum: ['', 'yes', 'no'], default: '' },
    locations: { type: [String], default: [] },
  },
  // Work history, newest first. start/end are "YYYY-MM"; end '' = current role.
  experience: {
    type: [new mongoose.Schema({
      id: { type: String, required: true },
      company: { type: String, default: '' },
      role: { type: String, default: '' },
      start: { type: String, default: '' },
      end: { type: String, default: '' },
      location: { type: String, default: '' },
      highlights: { type: String, default: '' },
    }, { _id: false })],
    default: [],
  },
  skills: { type: [String], default: [] },

  links: { type: [linkSchema], default: [] },
  projects: { type: [projectSchema], default: [] },
  // Serves Settings.resume at /u/<handle>/resume. Off by default.
  showResume: { type: Boolean, default: false },

  theme: {
    preset: { type: String, enum: ['clean', 'ink', 'warm', 'mono'], default: 'clean' },
    accent: { type: String, default: '#4f46e5' },
  },

  // Live coding stats, written only by lib/profileCard/stats.js. Each platform:
  // github { repos, followers, stars, languages[], user, at } · leetcode { total,
  // easy, medium, hard, rating, user, at } · codeforces { rating, maxRating, rank,
  // user, at }; errors { platform: message } from the last refresh.
  stats: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
  // Which platforms' stats the card shows.
  showStats: {
    github: { type: Boolean, default: true },
    leetcode: { type: Boolean, default: true },
    codeforces: { type: Boolean, default: true },
  },
  // { linkId: { status: ok|broken|unknown, code, reason, url, at } } from the
  // weekly check (lib/profileCard/health.js).
  linkHealth: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },

  // Other versions of the card for different audiences, at /u/<handle>/<slug>.
  // Empty lists mean "everything from the main card".
  variants: {
    type: [new mongoose.Schema({
      slug: { type: String, required: true },
      name: { type: String, default: '' },
      headline: { type: String, default: '' },   // '' = the main card's
      linkIds: { type: [String], default: [] },
      projectIds: { type: [String], default: [] },
      skills: { type: [String], default: [] },
      showStats: { type: Boolean, default: true },
    }, { _id: false })],
    default: [],
  },
}, { timestamps: true });

profileCardSchema.index({ userId: 1 }, { unique: true });
profileCardSchema.index({ handle: 1 }, { unique: true });

profileCardSchema.set('toJSON', {
  transform: (doc, ret) => {
    ret.id = ret._id.toString();
    delete ret._id;
    delete ret.__v;
    if (ret.photo) ret.photo = { size: ret.photo.size, at: ret.photo.at };
    return ret;
  },
});

module.exports = mongoose.model('ProfileCard', profileCardSchema);
