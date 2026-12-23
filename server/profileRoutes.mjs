import { query } from "./db.mjs";

const RECENT_MATCH_LIMIT = 20;
const DEFAULT_RATING = 1000;

/** Totals per mode plus win streaks across every mode. `rows` is newest first. */
export function summarizeHistory(rows) {
  const modes = {};
  let currentStreak = 0;
  let bestStreak = 0;
  let run = 0;
  let streakOpen = true;

  for (const row of rows) {
    const won = Number(row.placement) === 1;
    const mode = (modes[row.mode] ||= { played: 0, wins: 0 });
    mode.played += 1;
    if (won) {
      mode.wins += 1;
      run += 1;
      bestStreak = Math.max(bestStreak, run);
      if (streakOpen) currentStreak = run;
    } else {
      run = 0;
      streakOpen = false;
    }
  }

  return { modes, currentStreak, bestStreak };
}

export default function registerProfileRoutes(app) {
  app.get("/api/users/:userId/profile", async (req, res) => {
    const userId = req.params?.userId;
    if (!userId) {
      res.status(400).json({ message: "User id is required." });
      return;
    }

    try {
      const userResult = await query(
        `
          SELECT
            users.id,
            users.username,
            users.created_at,
            ratings.rating,
            ratings.games_played,
            ratings.wins,
            ratings.losses
          FROM users
          LEFT JOIN ratings ON ratings.user_id = users.id
          WHERE users.id = $1
            AND users.deleted_at IS NULL
          LIMIT 1
        `,
        [userId]
      );

      const userRow = userResult.rows[0];
      if (!userRow) {
        res.status(404).json({ message: "Player not found." });
        return;
      }

      // 1-based leaderboard rank. This MUST use the exact same ordering as the
      // leaderboard (rating DESC, created_at ASC, id ASC) so a tie doesn't rank
      // differently here than on the board: count everyone ordered strictly ahead.
      const rankResult = await query(
        `
          SELECT COUNT(*) + 1 AS rank
          FROM ratings r
          JOIN users u ON u.id = r.user_id
          JOIN ratings me ON me.user_id = $1
          JOIN users meu ON meu.id = $1
          WHERE u.deleted_at IS NULL
            AND (
              r.rating > me.rating
              OR (r.rating = me.rating AND u.created_at < meu.created_at)
              OR (r.rating = me.rating AND u.created_at = meu.created_at AND u.id < meu.id)
            )
        `,
        [userId]
      );

      const matchesResult = await query(
        `
          SELECT
            mp.match_id,
            mp.placement,
            mp.cards_remaining,
            mp.rating_before,
            mp.rating_after,
            mp.rating_delta,
            mp.created_at,
            m.room_name,
            m.player_count,
            m.rated,
            m.mode,
            m.winner_user_id,
            m.ended_at
          FROM match_participants mp
          JOIN matches m ON m.id = mp.match_id
          WHERE mp.user_id = $1
          ORDER BY mp.created_at DESC
          LIMIT $2
        `,
        [userId, RECENT_MATCH_LIMIT]
      );

      const historyResult = await query(
        `
          SELECT m.mode, mp.placement
          FROM match_participants mp
          JOIN matches m ON m.id = mp.match_id
          WHERE mp.user_id = $1
          ORDER BY mp.created_at DESC
          LIMIT 5000
        `,
        [userId]
      );

      res.json({
        stats: summarizeHistory(historyResult.rows),
        user: {
          id: userRow.id,
          username: userRow.username,
          rating: Number(userRow.rating ?? DEFAULT_RATING),
          gamesPlayed: Number(userRow.games_played ?? 0),
          wins: Number(userRow.wins ?? 0),
          losses: Number(userRow.losses ?? 0),
          rank: Number(rankResult.rows[0]?.rank ?? 0),
          memberSince: userRow.created_at,
        },
        recentMatches: matchesResult.rows.map((row) => ({
          matchId: row.match_id,
          roomName: row.room_name,
          playerCount: Number(row.player_count),
          rated: Boolean(row.rated),
          mode: row.mode,
          // placement 1 = won (true winner, or a survivor in a forfeited game);
          // works for both normal results and no-single-winner abandonments.
          won: Number(row.placement) === 1,
          placement: row.placement != null ? Number(row.placement) : null,
          cardsRemaining:
            row.cards_remaining != null ? Number(row.cards_remaining) : null,
          ratingBefore:
            row.rating_before != null ? Number(row.rating_before) : null,
          ratingAfter: row.rating_after != null ? Number(row.rating_after) : null,
          ratingDelta: row.rating_delta != null ? Number(row.rating_delta) : null,
          playedAt: row.ended_at || row.created_at,
        })),
      });
    } catch (error) {
      if (error?.code === "DATABASE_UNAVAILABLE") {
        res.status(503).json({
          message: "Profile storage is not configured. Set DATABASE_URL to enable profiles.",
        });
        return;
      }

      console.error("Profile route error:", error);
      res.status(500).json({ message: "Unable to load profile." });
    }
  });
}
