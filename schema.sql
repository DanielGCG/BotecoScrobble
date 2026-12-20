-- ==========================================================
-- BotecoScrobble - Schema MariaDB (limpo e enxuto)
-- ==========================================================
CREATE DATABASE IF NOT EXISTS `botecoscrobble`
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE `botecoscrobble`;

-- Descomente abaixo apenas se quiser recriar tudo do zero:
-- SET FOREIGN_KEY_CHECKS = 0;
-- DROP TABLE IF EXISTS `sb_scrobbles`, `sb_tracks`, `sb_albums`, `sb_artists`, `sb_sync_state`;
-- SET FOREIGN_KEY_CHECKS = 1;

-- 1. Artistas (nome + MBID da coleta; foto via Deezer; país via ListenBrainz)
CREATE TABLE IF NOT EXISTS `sb_artists` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `name` VARCHAR(255) NOT NULL,
  `mbid` CHAR(36) NULL,
  `area` VARCHAR(128) NULL,
  `genre` VARCHAR(64) NULL,
  `image_url` VARCHAR(512) NULL,
  `area_synced_at` DATETIME NULL,
  `image_synced_at` DATETIME NULL,
  UNIQUE KEY `uq_artist_name` (`name`(191)),
  INDEX `idx_artist_mbid` (`mbid`),
  INDEX `idx_artist_image_synced` (`image_synced_at`),
  INDEX `idx_artist_area_synced` (`area_synced_at`, `mbid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. Álbuns (título da coleta; capa 250px e gênero via Deezer)
CREATE TABLE IF NOT EXISTS `sb_albums` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `artistId` INT NOT NULL,
  `title` VARCHAR(255) NOT NULL,
  `cover_url` VARCHAR(512) NULL,
  `enriched_at` DATETIME NULL,
  UNIQUE KEY `uq_album_artist_title` (`artistId`, `title`(191)),
  INDEX `idx_album_enriched` (`enriched_at`),
  CONSTRAINT `fk_album_artist` FOREIGN KEY (`artistId`) REFERENCES `sb_artists` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Faixas (artista/álbum/título da coleta; capa e gênero via Deezer)
CREATE TABLE IF NOT EXISTS `sb_tracks` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `artistId` INT NOT NULL,
  `albumId` INT NULL,
  `artist` VARCHAR(255) NOT NULL,
  `track` VARCHAR(255) NOT NULL,
  `album` VARCHAR(255) NULL,
  `genre` VARCHAR(64) NULL,
  `duration_ms` INT UNSIGNED NULL,
  `image_url` VARCHAR(512) NULL,
  `enriched_at` DATETIME NULL,
  UNIQUE KEY `uq_artist_track` (`artist`(100), `track`(100)),
  INDEX `idx_track_artist` (`artistId`),
  INDEX `idx_track_album` (`albumId`),
  INDEX `idx_track_enriched` (`enriched_at`),
  CONSTRAINT `fk_track_artist` FOREIGN KEY (`artistId`) REFERENCES `sb_artists` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_track_album` FOREIGN KEY (`albumId`) REFERENCES `sb_albums` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. Scrobbles (histórico completo coletado do ListenBrainz)
CREATE TABLE IF NOT EXISTS `sb_scrobbles` (
  `uts` BIGINT NOT NULL,
  `user` VARCHAR(64) NOT NULL,
  `trackId` INT NOT NULL,
  `date_str` CHAR(10) NOT NULL,
  PRIMARY KEY (`uts`, `user`),
  INDEX `idx_scrobble_user_uts_track` (`user`, `uts`, `trackId`),
  INDEX `idx_scrobble_date` (`date_str`),
  INDEX `idx_scrobble_track` (`trackId`),
  CONSTRAINT `fk_scrobble_track` FOREIGN KEY (`trackId`) REFERENCES `sb_tracks` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. Checkpoint do Collector (retoma exatamente de onde parou)
CREATE TABLE IF NOT EXISTS `sb_sync_state` (
  `user` VARCHAR(64) PRIMARY KEY,
  `is_valid` TINYINT(1) NULL DEFAULT NULL,
  `remote_listen_count` INT UNSIGNED NULL,
  `account_oldest_uts` BIGINT NULL,
  `validated_at` DATETIME NULL,
  `newest_uts` BIGINT NULL,
  `oldest_uts` BIGINT NULL,
  `historical_done` TINYINT(1) NOT NULL DEFAULT 0,
  `last_synced_at` DATETIME NULL,
  `last_error` VARCHAR(255) NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
