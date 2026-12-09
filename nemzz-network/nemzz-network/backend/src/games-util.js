'use strict';
const presence = require('./presence');
const { bad, str, int, bool, imageUrl, gameUrl, slugify } = require('./util');

const GAME_SELECT = `
  SELECT g.*, c.slug AS category_slug, c.name AS category_name, c.icon AS category_icon,
         (SELECT ROUND(AVG(r.rating)::numeric, 1) FROM game_reviews r WHERE r.game_id = g.id) AS avg_rating,
         (SELECT COUNT(*) FROM game_reviews r WHERE r.game_id = g.id) AS review_count
         , cu.username AS creator_username, cp.display_name AS creator_display_name
    FROM games g
    LEFT JOIN categories c ON c.id = g.category_id
    LEFT JOIN users cu ON cu.id = g.created_by
    LEFT JOIN profiles cp ON cp.user_id = g.created_by`;

function presentGame(r, { full = false } = {}) {
  if (!r) return null;
  const live = presence.playingCounts().get(r.id) || 0;
  const g = {
    id: r.id,
    slug: r.slug,
    title: r.title,
    shortDescription: r.short_description,
    category: r.category_slug ? { slug: r.category_slug, name: r.category_name, icon: r.category_icon } : null,
    thumbnailUrl: r.thumbnail_url,
    bannerUrl: r.banner_url,
    supportsMultiplayer: r.supports_multiplayer,
    maxPlayers: r.max_players,
    featured: r.featured,
    enabled: r.enabled,
    playCount: Number(r.play_count) || 0,
    livePlayers: live,
    avgRating: r.avg_rating !== null && r.avg_rating !== undefined ? Number(r.avg_rating) : null,
    reviewCount: Number(r.review_count) || 0,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    reviewStatus: r.review_status || 'approved',
    engine: r.engine || 'url',
    creator: r.creator_username ? { id: r.created_by, username: r.creator_username, displayName: r.creator_display_name || r.creator_username } : null,
  };
  if (r.is_favorite !== undefined) g.isFavorite = !!r.is_favorite;
  if (r.last_played_at !== undefined) g.lastPlayedAt = r.last_played_at;
  if (full) {
    g.description = r.description;
    g.screenshots = Array.isArray(r.screenshots) ? r.screenshots : [];
    g.gameUrl = r.game_url;
    g.reviewNote = r.review_note || '';
  }
  return g;
}

/**
 * Validates game form fields (shared by the admin dashboard and player publishing).
 * adminFields = true also accepts "featured" and "enabled".
 */
function gameFields(b, partial, { adminFields = false } = {}) {
  const out = {};
  const req = !partial;
  if (b.title !== undefined || req) out.title = str(b.title, { name: 'Title', required: true, max: 100 });
  if (b.slug !== undefined || req) {
    const s = slugify(b.slug || b.title);
    if (!/^[a-z0-9-]{2,80}$/.test(s)) throw bad('Slug must be 2–80 lowercase letters, numbers or dashes.');
    out.slug = s;
  }
  if (b.shortDescription !== undefined) out.short_description = str(b.shortDescription, { name: 'Short description', max: 200 }) || '';
  if (b.description !== undefined) out.description = str(b.description, { name: 'Description', max: 10000 }) || '';
  if (b.categoryId !== undefined) out.category_id = int(b.categoryId, { name: 'Category', min: 1 });
  if (b.thumbnailUrl !== undefined) out.thumbnail_url = imageUrl(b.thumbnailUrl, 'Thumbnail');
  if (b.bannerUrl !== undefined) out.banner_url = imageUrl(b.bannerUrl, 'Banner');
  if (b.screenshots !== undefined) {
    if (!Array.isArray(b.screenshots) || b.screenshots.length > 10) throw bad('Screenshots must be a list of up to 10 image URLs.');
    out.screenshots = JSON.stringify(b.screenshots.filter(Boolean).map((u) => imageUrl(u, 'Screenshot')));
  }
  if (b.gameUrl !== undefined || req) out.game_url = gameUrl(b.gameUrl);
  if (b.supportsMultiplayer !== undefined) out.supports_multiplayer = !!bool(b.supportsMultiplayer);
  if (b.maxPlayers !== undefined) out.max_players = int(b.maxPlayers, { name: 'Max players', min: 1, max: 100 }) || 1;
  if (adminFields) {
    if (b.featured !== undefined) out.featured = !!bool(b.featured);
    if (b.enabled !== undefined) out.enabled = !!bool(b.enabled);
  }
  if (out.supports_multiplayer && (out.max_players || 1) < 2 && b.maxPlayers !== undefined) {
    throw bad('Multiplayer games need max players of at least 2.');
  }
  return out;
}

module.exports = { GAME_SELECT, presentGame, gameFields };
