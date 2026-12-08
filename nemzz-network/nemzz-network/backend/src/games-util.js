'use strict';
const presence = require('./presence');

const GAME_SELECT = `
  SELECT g.*, c.slug AS category_slug, c.name AS category_name, c.icon AS category_icon,
         (SELECT ROUND(AVG(r.rating)::numeric, 1) FROM game_reviews r WHERE r.game_id = g.id) AS avg_rating,
         (SELECT COUNT(*) FROM game_reviews r WHERE r.game_id = g.id) AS review_count
    FROM games g
    LEFT JOIN categories c ON c.id = g.category_id`;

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
  };
  if (r.is_favorite !== undefined) g.isFavorite = !!r.is_favorite;
  if (r.last_played_at !== undefined) g.lastPlayedAt = r.last_played_at;
  if (full) {
    g.description = r.description;
    g.screenshots = Array.isArray(r.screenshots) ? r.screenshots : [];
    g.gameUrl = r.game_url;
  }
  return g;
}

module.exports = { GAME_SELECT, presentGame };
