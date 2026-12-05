"""RAG local (PROMPT v55, Seção 1.7).

SQLite + FTS5 (fallback LIKE/BM25 quando FTS5 indisponível). Tabelas
``doc_revisions`` (doc_id, latest_revision, deleted_revision, is_deleted,
is_private, updated_at) e ``chunks`` (com is_private). Fronteira estrita:
documentos privados (is_private = 1) nunca entram no manifesto/reindex público
nem em buscas de contexto público (search.isPrivate === false).
"""

from __future__ import annotations

import re
import sqlite3
import threading
import time

CHUNK_CHARS = 600
CHUNK_OVERLAP = 100
MAX_CHUNKS_POR_BATCH = 3
MAX_RESULTADOS = 10


def fatiar_chunks(texto: str) -> list[str]:
    """Chunks de ~600 caracteres com overlap de ~100."""
    if not texto:
        return []
    chunks = []
    inicio = 0
    while inicio < len(texto):
        fim = min(len(texto), inicio + CHUNK_CHARS)
        chunks.append(texto[inicio:fim])
        if fim >= len(texto):
            break
        inicio = fim - CHUNK_OVERLAP
    return chunks


class RagStore:
    def __init__(self, caminho: str = ":memory:") -> None:
        self.caminho = caminho
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(caminho, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._fts5 = False
        self._criar_tabelas()

    def _criar_tabelas(self) -> None:
        with self._lock:
            cur = self._conn.cursor()
            cur.execute(
                """CREATE TABLE IF NOT EXISTS doc_revisions (
                    doc_id TEXT PRIMARY KEY,
                    latest_revision INTEGER NOT NULL DEFAULT 0,
                    deleted_revision INTEGER NOT NULL DEFAULT 0,
                    is_deleted INTEGER NOT NULL DEFAULT 0,
                    is_private INTEGER NOT NULL DEFAULT 0,
                    updated_at INTEGER NOT NULL DEFAULT 0
                )"""
            )
            cur.execute(
                """CREATE TABLE IF NOT EXISTS chunks (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    doc_id TEXT NOT NULL,
                    chunk_index INTEGER NOT NULL,
                    texto TEXT NOT NULL,
                    is_private INTEGER NOT NULL DEFAULT 0
                )"""
            )
            try:
                cur.execute("CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(texto, content='chunks', content_rowid='id')")
                self._fts5 = True
            except Exception:
                self._fts5 = False
            self._conn.commit()

    # -- revisões ---------------------------------------------------------------

    def revisao(self, doc_id: str) -> dict | None:
        with self._lock:
            cur = self._conn.execute("SELECT * FROM doc_revisions WHERE doc_id = ?", (doc_id,))
            linha = cur.fetchone()
            if linha is None:
                return None
            return dict(linha)

    def _estado(self, doc_id: str) -> dict | None:
        rev = self.revisao(doc_id)
        if rev is None:
            return None
        return {"latest_revision": rev["latest_revision"], "deleted_revision": rev["deleted_revision"]}

    # -- ingest / delete ---------------------------------------------------------

    def ingest(self, doc_id: str, doc_revision: int, is_private: bool, content: str) -> dict:
        """Ingestão: rejeita docRevision <= max(latest, deleted). Retorna
        {"ok": True, "chunks": n} ou {"ok": False, "erro": ...}."""
        from models import validar_doc_revision

        with self._lock:
            estado = self._estado(doc_id)
            ok, erro = validar_doc_revision(doc_revision, estado)
            if not ok:
                return {"ok": False, "erro": erro}
            is_priv = 1 if is_private else 0
            agora = int(time.time() * 1000)
            self._conn.execute(
                """INSERT INTO doc_revisions (doc_id, latest_revision, deleted_revision, is_deleted, is_private, updated_at)
                   VALUES (?, ?, 0, 0, ?, ?)
                   ON CONFLICT(doc_id) DO UPDATE SET latest_revision=excluded.latest_revision,
                   is_deleted=0, is_private=excluded.is_private, updated_at=excluded.updated_at""",
                (doc_id, doc_revision, is_priv, agora),
            )
            self._conn.execute("DELETE FROM chunks WHERE doc_id = ?", (doc_id,))
            chunks = fatiar_chunks(content)[:MAX_CHUNKS_POR_BATCH] if content else []
            for i, texto in enumerate(chunks):
                cur = self._conn.execute(
                    "INSERT INTO chunks (doc_id, chunk_index, texto, is_private) VALUES (?, ?, ?, ?)",
                    (doc_id, i, texto, is_priv),
                )
                if self._fts5:
                    self._conn.execute("INSERT INTO chunks_fts (rowid, texto) VALUES (?, ?)", (cur.lastrowid, texto))
            self._conn.commit()
            return {"ok": True, "chunks": len(chunks)}

    def delete(self, doc_id: str, doc_revision: int) -> dict:
        with self._lock:
            rev = self.revisao(doc_id)
            deleted_atual = rev["deleted_revision"] if rev else 0
            latest_atual = rev["latest_revision"] if rev else 0
            novo_deleted = max(deleted_atual, doc_revision)
            agora = int(time.time() * 1000)
            self._conn.execute(
                """INSERT INTO doc_revisions (doc_id, latest_revision, deleted_revision, is_deleted, is_private, updated_at)
                   VALUES (?, ?, ?, 1, ?, ?)
                   ON CONFLICT(doc_id) DO UPDATE SET deleted_revision=excluded.deleted_revision,
                   is_deleted=1, updated_at=excluded.updated_at""",
                (doc_id, latest_atual, novo_deleted, rev["is_private"] if rev else 0, agora),
            )
            self._conn.execute("DELETE FROM chunks WHERE doc_id = ?", (doc_id,))
            self._conn.commit()
            return {"ok": True, "deleted_revision": novo_deleted}

    # -- busca -------------------------------------------------------------------

    def search(self, query: str, is_private: bool, limit: int = MAX_RESULTADOS) -> list[dict]:
        """Busca pública (isPrivate === false) filtra is_private = 0; busca
        privada pode consultar is_private IN (0, 1)."""
        with self._lock:
            termos = [t for t in re.split(r"\s+", query.strip()) if t]
            if not termos:
                return []
            if self._fts5:
                consulta = " OR ".join(f'"{t}"' for t in termos)
                if is_private:
                    cur = self._conn.execute(
                        "SELECT c.doc_id, c.texto FROM chunks c JOIN chunks_fts f ON f.rowid = c.id "
                        "WHERE chunks_fts MATCH ? LIMIT ?",
                        (consulta, limit),
                    )
                else:
                    cur = self._conn.execute(
                        "SELECT c.doc_id, c.texto FROM chunks c JOIN chunks_fts f ON f.rowid = c.id "
                        "WHERE chunks_fts MATCH ? AND c.is_private = 0 LIMIT ?",
                        (consulta, limit),
                    )
                linhas = cur.fetchall()
                if linhas:
                    return [{"docId": r["doc_id"], "texto": r["texto"]} for r in linhas]
            # Fallback LIKE/BM25 simples.
            cond = " OR ".join("texto LIKE ?" for _ in termos)
            params = [f"%{t}%" for t in termos]
            if is_private:
                cur = self._conn.execute(
                    f"SELECT doc_id, texto FROM chunks WHERE ({cond}) LIMIT ?", (*params, limit)
                )
            else:
                cur = self._conn.execute(
                    f"SELECT doc_id, texto FROM chunks WHERE is_private = 0 AND ({cond}) LIMIT ?",
                    (*params, limit),
                )
            return [{"docId": r["doc_id"], "texto": r["texto"]} for r in cur.fetchall()]

    # -- reindex (conjunto público elegível, is_private = 0) --------------------

    def reindex_start(self, session_id: str, snapshot_revision: int) -> dict:
        with self._lock:
            self._reindex = {
                "session_id": session_id,
                "snapshot_revision": snapshot_revision,
                "estado": "active",
                "paginas": {},
            }
            return {"ok": True, "estado": "active"}

    def reindex_batch(self, session_id: str, docs: list[dict], is_private: bool) -> dict:
        """Batch aceito só com sessão active e isPrivate === false; aplica as
        mesmas regras de docRevision do ingest, sempre com is_private = 0."""
        with self._lock:
            sessao = getattr(self, "_reindex", None)
            if sessao is None or sessao["session_id"] != session_id or sessao["estado"] != "active":
                return {"ok": False, "erro": "sessão de reindex inativa ou desconhecida"}
            if is_private is not False:
                return {"ok": False, "erro": "batch de reindex só aceita documentos públicos"}
            resultados = []
            for doc in docs:
                r = self.ingest(doc["docId"], doc["docRevision"], False, doc.get("content", ""))
                resultados.append({"docId": doc["docId"], "ok": r["ok"]})
            return {"ok": True, "resultados": resultados}

    def reindex_manifest(self, session_id: str, page_index: int, doc_ids: list[str], is_final: bool) -> dict:
        """Manifesto paginado: páginas contíguas 0..N, mesmo sessionId e
        snapshotRevision; páginas repetidas idênticas são idempotentes; lacunas
        ou conflito invalidam a sessão."""
        with self._lock:
            sessao = getattr(self, "_reindex", None)
            if sessao is None or sessao["session_id"] != session_id or sessao["estado"] != "active":
                return {"ok": False, "erro": "sessão de reindex inativa ou desconhecida"}
            paginas = sessao["paginas"]
            if page_index in paginas:
                if paginas[page_index] != list(doc_ids):
                    sessao["estado"] = "invalidated"
                    return {"ok": False, "erro": "página conflitante invalida a sessão"}
                return {"ok": True, "enumerationComplete": False}
            esperado = len(paginas)
            if page_index != esperado:
                sessao["estado"] = "invalidated"
                return {"ok": False, "erro": "lacuna no manifesto invalida a sessão"}
            paginas[page_index] = list(doc_ids)
            completo = bool(is_final)
            sessao["enumeration_complete"] = completo
            return {"ok": True, "enumerationComplete": completo}

    def reindex_invalidate(self, session_id: str, reason: str = "") -> dict:
        with self._lock:
            sessao = getattr(self, "_reindex", None)
            if sessao is None or sessao["session_id"] != session_id:
                return {"ok": False, "erro": "sessão desconhecida"}
            sessao["estado"] = "invalidated"
            return {"ok": True, "estado": "invalidated", "reason": reason}

    def reindex_commit(self, session_id: str) -> dict:
        """Commit só com enumerationComplete e estado active: remove chunks de
        docs públicos ausentes do manifesto com latest_revision <= snapshot,
        preservando docs públicos pós-snapshot e TODOS os privados."""
        with self._lock:
            sessao = getattr(self, "_reindex", None)
            if sessao is None or sessao["session_id"] != session_id:
                return {"ok": False, "erro": "sessão desconhecida"}
            if sessao["estado"] != "active" or not sessao.get("enumeration_complete"):
                return {"ok": False, "erro": "commit exige enumerationComplete e estado active"}
            snapshot = sessao["snapshot_revision"]
            manifesto: set[str] = set()
            for ids in sessao["paginas"].values():
                manifesto.update(ids)
            cur = self._conn.execute(
                "SELECT doc_id, latest_revision FROM doc_revisions WHERE is_private = 0 AND is_deleted = 0"
            )
            removidos = []
            for linha in cur.fetchall():
                doc_id = linha["doc_id"]
                if doc_id not in manifesto and linha["latest_revision"] <= snapshot:
                    self._conn.execute("DELETE FROM chunks WHERE doc_id = ?", (doc_id,))
                    self._conn.execute(
                        "UPDATE doc_revisions SET is_deleted = 1, deleted_revision = MAX(deleted_revision, ?) WHERE doc_id = ?",
                        (snapshot, doc_id),
                    )
                    removidos.append(doc_id)
            self._conn.commit()
            sessao["estado"] = "committed"
            return {"ok": True, "removidos": removidos}
