#!/data/data/com.termux/files/usr/bin/bash
# run_orquestrador.sh — Launcher do Orquestrador Study RPG (PROMPT v55, Fase 1.1).
# Uso: bash run_orquestrador.sh
# Adquire termux-wake-lock, inicia orquestrador.py, valida PID, encaminha
# SIGTERM/SIGINT ao servidor, aguarda (wait) e libera o Wake Lock via trap
# SOMENTE após o encerramento confirmado.
set -euo pipefail
umask 077

DIRETORIO_SCRIPT="$(cd "$(dirname "$0")" && pwd)"
PID_ARQUIVO="$HOME/.orquestrador.pid"
VENV_DIR="$HOME/.venv-orquestrador"

log() { printf '[run] %s\n' "$*"; }

# Wake Lock: no-op limpo quando o binário não existe (Linux padrão).
adquirir_wake_lock() {
  if command -v termux-wake-lock >/dev/null 2>&1; then
    termux-wake-lock
    log "termux-wake-lock adquirido"
  else
    log "termux-wake-lock ausente neste ambiente — seguindo sem Wake Lock"
  fi
}

liberar_wake_lock() {
  if command -v termux-wake-unlock >/dev/null 2>&1; then
    termux-wake-unlock
    log "termux-wake-unlock liberado"
  fi
}

# O trap só libera o Wake Lock após o encerramento confirmado do servidor.
limpeza() {
  if [ -n "${PID_SERVIDOR:-}" ] && kill -0 "$PID_SERVIDOR" 2>/dev/null; then
    kill -TERM "$PID_SERVIDOR" 2>/dev/null || true
    wait "$PID_SERVIDOR" 2>/dev/null || true
  fi
  rm -f "$PID_ARQUIVO"
  liberar_wake_lock
}
trap limpeza EXIT
trap 'kill -TERM "$PID_SERVIDOR" 2>/dev/null || true' TERM INT

adquirir_wake_lock

if [ -d "$VENV_DIR/bin" ]; then
  # shellcheck disable=SC1091
  . "$VENV_DIR/bin/activate"
fi

export OLLAMA_MAX_LOADED_MODELS=2
export OLLAMA_NUM_PARALLEL=2
export OLLAMA_MAX_QUEUE=8
export OLLAMA_KV_CACHE_TYPE=q8_0

cd "$DIRETORIO_SCRIPT"
python3 -m uvicorn orquestrador:app --host 127.0.0.1 --port 8000 --workers 1 &
PID_SERVIDOR=$!
echo "$PID_SERVIDOR" > "$PID_ARQUIVO"

sleep 2
if ! kill -0 "$PID_SERVIDOR" 2>/dev/null; then
  log "ERRO: servidor não subiu (PID $PID_SERVIDOR morto)"
  exit 1
fi
log "Orquestrador no ar: http://127.0.0.1:8000 (PID $PID_SERVIDOR)"

# Aguarda a terminação confirmada; o trap EXIT faz a limpeza depois.
wait "$PID_SERVIDOR"
