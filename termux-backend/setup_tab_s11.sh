#!/data/data/com.termux/files/usr/bin/bash
# setup_tab_s11.sh — Instalação do Orquestrador Study RPG no Termux (Tab S11).
# PROMPT v55, Fase 1.1. Uso: bash setup_tab_s11.sh
# Nunca execute via `curl | bash`. Rode o arquivo baixado/verificado.
set -euo pipefail
umask 077

DIRETORIO_SCRIPT="$(cd "$(dirname "$0")" && pwd)"
TOKEN_ARQUIVO="$HOME/.orquestrador_token"
SECRETS_ARQUIVO="$HOME/.orquestrador_secrets.json"
PORTA=8000

# O trap limpa SÓ temporários do instalador. Nunca libera o Wake Lock do
# servidor em background (o servidor tem seu próprio trap em run_orquestrador.sh).
TMP_INSTALADOR="$(mktemp -d)"
trap 'rm -rf "$TMP_INSTALADOR"' EXIT

log() { printf '[setup] %s\n' "$*"; }

# --- 1. Checa dependências nativas Termux (sem instalar às cegas) ------------
log "Verificando pacotes nativos Termux (pkg show / apt-cache policy)..."
PACOTES_NATIVOS="python-pydantic python-numpy python-onnxruntime python-pillow poppler ffmpeg"
for pacote in $PACOTES_NATIVOS; do
  if command -v pkg >/dev/null 2>&1; then
    if pkg show "$pacote" >/dev/null 2>&1; then
      log "nativo disponível: $pacote"
    else
      log "AVISO: $pacote indisponível no Termux — capacidade dependente desativada (motivo registrado, sem substituição silenciosa)"
    fi
  else
    log "AVISO: pkg ausente neste ambiente (Linux padrão) — $pacote não verificado; capacidade dependente desativada neste ambiente"
  fi
done

# --- 2. Encerra instância antiga validando PID/caminho ------------------------
PID_ARQUIVO="$HOME/.orquestrador.pid"
if [ -f "$PID_ARQUIVO" ]; then
  PID_ANTIGO="$(cat "$PID_ARQUIVO" || true)"
  if [ -n "${PID_ANTIGO:-}" ] && kill -0 "$PID_ANTIGO" 2>/dev/null; then
    CMDLINE="$(tr '\0' ' ' < "/proc/$PID_ANTIGO/cmdline" 2>/dev/null || true)"
    case "$CMDLINE" in
      *orquestrador.py*) log "Encerrando instância antiga (PID $PID_ANTIGO)"; kill "$PID_ANTIGO" || true; sleep 2 ;;
      *) log "PID $PID_ANTIGO não é o orquestrador; não será encerrado" ;;
    esac
  fi
fi

# --- 3. Checa a porta sem matar processos alheios ------------------------------
if command -v ss >/dev/null 2>&1; then
  if ss -ltn 2>/dev/null | grep -q ":$PORTA "; then
    log "AVISO: porta $PORTA já ocupada por outro processo — não será encerrado; revise antes de subir o servidor"
  fi
elif command -v lsof >/dev/null 2>&1; then
  if lsof -i ":$PORTA" >/dev/null 2>&1; then
    log "AVISO: porta $PORTA já ocupada por outro processo — não será encerrado"
  fi
fi

# --- 4. Token e segredos (0600) ------------------------------------------------
if [ ! -f "$TOKEN_ARQUIVO" ]; then
  log "Gerando token local em $TOKEN_ARQUIVO (0600)..."
  TOKEN_GERADO="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
  printf '%s' "$TOKEN_GERADO" > "$TOKEN_ARQUIVO.tmp"
  chmod 0600 "$TOKEN_ARQUIVO.tmp"
  mv "$TOKEN_ARQUIVO.tmp" "$TOKEN_ARQUIVO"
  unset TOKEN_GERADO
else
  chmod 0600 "$TOKEN_ARQUIVO" || true
  log "Token local já existe (0600 validado)"
fi
if [ ! -f "$SECRETS_ARQUIVO" ]; then
  printf '%s' '{}' > "$SECRETS_ARQUIVO.tmp"
  chmod 0600 "$SECRETS_ARQUIVO.tmp"
  mv "$SECRETS_ARQUIVO.tmp" "$SECRETS_ARQUIVO"
  log "Arquivo de segredos criado vazio em $SECRETS_ARQUIVO (0600)"
else
  chmod 0600 "$SECRETS_ARQUIVO" || true
fi

# --- 5. Ambiente Python isolado ------------------------------------------------
VENV_DIR="$HOME/.venv-orquestrador"
if [ ! -d "$VENV_DIR" ]; then
  log "Criando venv em $VENV_DIR (--system-site-packages para reaproveitar pacotes nativos Termux)..."
  python3 -m venv --system-site-packages "$VENV_DIR"
fi
# shellcheck disable=SC1091
. "$VENV_DIR/bin/activate"
log "Instalando dependências Python puras de requirements.txt (máx. 3 tentativas)..."
TENTATIVA=1
until pip install -r "$DIRETORIO_SCRIPT/requirements.txt"; do
  TENTATIVA=$((TENTATIVA + 1))
  if [ "$TENTATIVA" -gt 3 ]; then
    log "ERRO: pip install falhou após 3 tentativas"
    exit 1
  fi
  log "Tentativa $TENTATIVA de 3..."
  sleep 2
done

# --- 6. Registra versões --------------------------------------------------------
log "Versões pkg/pip registradas:"
{ command -v pkg >/dev/null 2>&1 && pkg list-installed 2>/dev/null | grep -E 'python|poppler|ffmpeg' || true; } | tee "$TMP_INSTALADOR/versoes_pkg.txt" || true
pip freeze | tee "$TMP_INSTALADOR/versoes_pip.txt" || true

# --- 7. Validação de inicialização real -----------------------------------------
log "Validando importação do orquestrador..."
python3 -c "import sys; sys.path.insert(0, '$DIRETORIO_SCRIPT'); import orquestrador; print('orquestrador importado; app =', orquestrador.app.title)"

log "Setup concluído. Para iniciar o servidor: bash $DIRETORIO_SCRIPT/run_orquestrador.sh"
