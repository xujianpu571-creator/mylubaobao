import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync, readFileSync, type Stats } from 'node:fs';
import { mkdir, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { canRemoveCourse, type Asset, type AssetPurpose } from '../../../contracts/assets.ts';

type AssetRow = Omit<Asset, 'available' | 'removedFromList'> & { storageKey: string };
type AssetListRow = AssetRow & { removedFromList: 0 | 1 };
type AssetInput = Pick<Asset, 'name' | 'kind' | 'mime' | 'purpose'>;

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const columns = 'id, name, kind, mime, size, purpose, checksum, created_at AS createdAt, storage_key AS storageKey, remark';

function missingFile(error: unknown) {
  return ['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '');
}

function matches(row: AssetRow, stat: Stats) {
  return stat.isFile() && stat.size === row.size;
}

function assetInfo(row: AssetRow, available: boolean): Asset {
  return {
    id: row.id, name: row.name, kind: row.kind, mime: row.mime, size: row.size,
    purpose: row.purpose, checksum: row.checksum, createdAt: row.createdAt, available,
    remark: row.remark ?? '',
  };
}

export function createAssetStore(db: DatabaseSync, directory: string | undefined) {
  db.exec(readFileSync(new URL('../../db/migrations/003-assets.sql', import.meta.url), 'utf8'));
  // 旧库 assets 表的 CHECK 约束不含 audio，需重建表以放行音频课件（幂等）。
  const assetsSchema = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'assets'").get() as { sql: string } | undefined;
  if (assetsSchema && !assetsSchema.sql.includes("'audio'")) {
    db.exec(readFileSync(new URL('../../db/migrations/020-asset-audio.sql', import.meta.url), 'utf8'));
  }
  // H5 课件（kind = html）同理需要重建表放行，否则上传会在 CHECK 约束上 500。
  const htmlSchema = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'assets'").get() as { sql: string } | undefined;
  if (htmlSchema && !htmlSchema.sql.includes("'html'")) {
    db.exec(readFileSync(new URL('../../db/migrations/026-asset-html.sql', import.meta.url), 'utf8'));
  }
  // Keynote 课件（kind = keynote）同理需要重建表放行，否则上传会在 CHECK 约束上 500。
  const keynoteSchema = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'assets'").get() as { sql: string } | undefined;
  if (keynoteSchema && !keynoteSchema.sql.includes("'keynote'")) {
    db.exec(readFileSync(new URL('../../db/migrations/050-asset-keynote.sql', import.meta.url), 'utf8'));
  }
  // 旧库 assets 表没有备注列：按列是否存在补列，保证每次启动幂等。
  const remarkColumn = db.prepare("SELECT 1 FROM pragma_table_info('assets') WHERE name = 'remark'").get();
  if (!remarkColumn) {
    db.exec(readFileSync(new URL('../../db/migrations/051-asset-remark.sql', import.meta.url), 'utf8'));
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'removed_ppt_courses'").get()) {
    db.exec('INSERT OR IGNORE INTO removed_courses (asset_id) SELECT asset_id FROM removed_ppt_courses');
  }
  const list = db.prepare(`
    SELECT ${columns}, EXISTS (SELECT 1 FROM removed_courses WHERE asset_id = assets.id) AS removedFromList
    FROM assets ORDER BY created_at, rowid
  `);
  const get = db.prepare(`SELECT ${columns} FROM assets WHERE id = ?`);
  const updateRemark = db.prepare('UPDATE assets SET remark = ? WHERE id = ?');
  const removeCourse = db.prepare('INSERT INTO removed_courses (asset_id) VALUES (?) ON CONFLICT (asset_id) DO NOTHING');
  const insert = db.prepare(`
    INSERT INTO assets (id, name, kind, mime, size, purpose, checksum, created_at, storage_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  function lookup(id: string) {
    return idPattern.test(id) ? get.get(id) as AssetRow | undefined : undefined;
  }

  function pathFor(row: AssetRow) {
    return directory && row.storageKey === row.id && idPattern.test(row.storageKey)
      ? join(directory, row.storageKey)
      : undefined;
  }

  function available(row: AssetRow) {
    const path = pathFor(row);
    if (!path) return false;
    try {
      return matches(row, lstatSync(path));
    } catch (error) {
      if (missingFile(error)) return false;
      throw error;
    }
  }

  return {
    configured: Boolean(directory),
    directory,
    list: () => (list.all() as AssetListRow[]).map((row) => {
      const asset = assetInfo(row, available(row));
      if (row.removedFromList) asset.removedFromList = true;
      return asset;
    }),
    removeCourseFromList(id: string) {
      const row = lookup(id);
      if (!row || !canRemoveCourse(row)) return false;
      removeCourse.run(id);
      return true;
    },
    getMetadata(id: string) {
      const row = lookup(id);
      return row && assetInfo(row, available(row));
    },
    /** 保存课件备注（挂在资产上跨场保留）；只接受已存在的课件资产。 */
    setRemark(id: string, remark: string) {
      const row = lookup(id);
      if (!row || row.purpose !== 'course') return undefined;
      updateRemark.run(remark, id);
      const saved = lookup(id);
      return saved && assetInfo(saved, available(saved));
    },
    exists(id: string, purpose: AssetPurpose) {
      const row = lookup(id);
      return row !== undefined &&
        (purpose === 'background' ? row.kind === 'image' : row.purpose === 'course') &&
        available(row);
    },
    async save(input: AssetInput, bytes: Buffer): Promise<Asset> {
      if (!directory) throw new Error('未配置课件存储目录。');
      const id = randomUUID();
      const row = {
        ...input,
        id,
        storageKey: id,
        size: bytes.length,
        checksum: createHash('sha256').update(bytes).digest('hex'),
        createdAt: new Date().toISOString(),
      };

      await mkdir(directory, { recursive: true, mode: 0o700 });
      const path = join(directory, id);
      const file = await open(path, 'wx', 0o600);
      try {
        try {
          await file.writeFile(bytes);
          if (!matches(row, await file.stat())) throw new Error('课件未完整写入。');
          await file.sync();
        } finally {
          await file.close();
        }
        // The database row publishes the file only after the original bytes are written.
        insert.run(id, row.name, row.kind, row.mime, row.size, row.purpose, row.checksum, row.createdAt, id);
        return assetInfo(row, true);
      } catch (error) {
        await unlink(path).catch((cleanupError: unknown) => {
          if (!missingFile(cleanupError)) throw new AggregateError([error, cleanupError], '课件保存及清理失败。');
        });
        throw error;
      }
    },
    async openContent(id: string) {
      const row = lookup(id);
      const path = row && pathFor(row);
      if (!row || !path || !available(row)) return undefined;

      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        .catch((error: unknown) => {
          if (missingFile(error)) return undefined;
          throw error;
        });
      if (!file) return undefined;
      try {
        if (matches(row, await file.stat())) return { file, asset: assetInfo(row, true) };
      } catch (error) {
        await file.close();
        throw error;
      }
      await file.close();
      return undefined;
    },
  };
}
