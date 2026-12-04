#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"

CUSTOM_EXTENSIONS=(
  "spotify-lyrics-bar@local"
  "seamless-corner@local"
)

mkdir -p \
  "$REPO_DIR/gnome/dconf" \
  "$REPO_DIR/gnome/custom-extensions" \
  "$REPO_DIR/appearance/archives" \
  "$REPO_DIR/appearance/wallpapers" \
  "$REPO_DIR/audio/pipewire" \
  "$REPO_DIR/audio/ladspa" \
  "$REPO_DIR/grub"

echo "==> 1. Capturing GNOME settings..."
for section in shell desktop mutter settings-daemon nautilus tweaks; do
  dconf dump "/org/gnome/$section/" > "$REPO_DIR/gnome/dconf/gnome-${section}.ini"
done
dconf dump /org/gtk/ > "$REPO_DIR/gnome/dconf/gtk.ini"
sed -i "s|$HOME\vert{}__HOME__\vert{}g" "$REPO_DIR/gnome/dconf/"*.ini

echo "==> 2. Auto-grabbing active wallpapers..."
rm -f "$REPO_DIR/appearance/wallpapers/"*
grab_wallpaper() {
  local key="$1" label="$2" uri src_path ext
  uri="$(gsettings get org.gnome.desktop.background "$key" | tr -d "'")"
  if [[ "$uri" == file://* ]]; then
    src_path="$(python3 -c 'import sys, urllib.parse; print(urllib.parse.unquote(urllib.parse.urlparse(sys.argv[1]).path))' "$uri")"
    if [[ -f "$src_path" ]]; then
      ext="${src_path##*.}"
      cp -a "$src_path" "$REPO_DIR/appearance/wallpapers/${label}.${ext}"
      echo "${label}.${ext}" > "$REPO_DIR/appearance/wallpapers/${label}.name"
    fi
  fi
}
grab_wallpaper "picture-uri" "wallpaper-light"
grab_wallpaper "picture-uri-dark" "wallpaper-dark"

echo "==> 3. Capturing GNOME extensions..."
gnome-extensions list --user > "$REPO_DIR/gnome/extensions.txt"
EXT_SRC="$HOME/.local/share/gnome-shell/extensions"
for uuid in "${CUSTOM_EXTENSIONS[@]}"; do
  if [[ -d "$EXT_SRC/$uuid" ]]; then
    rm -rf "$REPO_DIR/gnome/custom-extensions/$uuid"
    cp -a "$EXT_SRC/$uuid" "$REPO_DIR/gnome/custom-extensions/"
    grep -vxF "$uuid" "$REPO_DIR/gnome/extensions.txt" > "$REPO_DIR/gnome/extensions.txt.tmp" || true
    mv "$REPO_DIR/gnome/extensions.txt.tmp" "$REPO_DIR/gnome/extensions.txt"
  fi
done

echo "==> 4. Backing up GTK3/GTK4 styling, themes, icons, and fonts..."
[[ -d "$HOME/.config/gtk-3.0" ]] && rsync -a --delete "$HOME/.config/gtk-3.0/" "$REPO_DIR/appearance/gtk-3.0/"
[[ -d "$HOME/.config/gtk-4.0" ]] && rsync -a --delete "$HOME/.config/gtk-4.0/" "$REPO_DIR/appearance/gtk-4.0/"

archive_if_exists() {
  local out_file="$1"; shift
  local existing=()
  for p in "$@"; do
    [[ -d "$HOME/$p" ]] && existing+=("$p")
  done
  (( ${#existing[@]} > 0 )) && tar -C "$HOME" --zstd -cf "$out_file" "${existing[@]}"
}
archive_if_exists "$REPO_DIR/appearance/archives/themes.tar.zst" ".themes" ".local/share/themes"
archive_if_exists "$REPO_DIR/appearance/archives/icons.tar.zst"  ".icons"  ".local/share/icons"
archive_if_exists "$REPO_DIR/appearance/archives/fonts.tar.zst"  ".fonts"  ".local/share/fonts"

echo "==> 5. Capturing PipeWire noise suppression and LADSPA plugins..."
if [[ -d "$HOME/.config/pipewire" ]]; then
  rsync -a --delete "$HOME/.config/pipewire/" "$REPO_DIR/audio/pipewire/"
  while IFS= read -r plugin_path; do
    [[ -z "$plugin_path" ]] && continue
    expanded="${plugin_path/#\~/$HOME}"
    if [[ -f "$expanded" ]]; then
      fname="$(basename "$expanded")"
      cp -a "$expanded" "$REPO_DIR/audio/ladspa/$fname"
      find "$REPO_DIR/audio/pipewire" -type f -name "*.conf" \
        -exec sed -i "s|$plugin_path\vert{}__HOME__/.local/lib/ladspa/$fname|g" {} +
    fi
  done < <(grep -rhoE '(/[^"[:space:]]+\.so)' "$HOME/.config/pipewire" 2>/dev/null | sort -u)
  find "$REPO_DIR/audio/pipewire" -type f -name "*.conf" -exec sed -i "s|$HOME|__HOME__|g" {} +
fi

echo "==> 6. Capturing GRUB theme and menu settings..."
(
  set +u
  [[ -r /etc/default/grub ]] && source /etc/default/grub
  for cfg in /etc/default/grub.d/*.cfg; do [[ -r "$cfg" ]] && source "$cfg"; done
  out="$REPO_DIR/grub/99-custom-grub.cfg"
  : > "$out"
  if [[ -n "${GRUB_THEME:-}" && -r "$GRUB_THEME" ]]; then
    theme_dir="$(dirname "$GRUB_THEME")"
    theme_name="$(basename "$theme_dir")"
    theme_file="$(basename "$GRUB_THEME")"
    tar -C "$(dirname "$theme_dir")" --zstd -cf "$REPO_DIR/grub/theme.tar.zst" "$theme_name"
    echo "GRUB_THEME=\"/boot/grub/themes/$theme_name/$theme_file\"" >> "$out"
  fi
  if [[ -n "${GRUB_BACKGROUND:-}" && -r "$GRUB_BACKGROUND" ]]; then
    bg_name="$(basename "$GRUB_BACKGROUND")"
    cp -a "$GRUB_BACKGROUND" "$REPO_DIR/grub/$bg_name"
    echo "GRUB_BACKGROUND=\"/boot/grub/themes/$bg_name\"" >> "$out"
  fi
  for var in GRUB_GFXMODE GRUB_GFXPAYLOAD_LINUX GRUB_TIMEOUT_STYLE GRUB_TIMEOUT GRUB_DEFAULT GRUB_SAVEDEFAULT GRUB_DISABLE_OS_PROBER; do
    [[ -n "${!var:-}" ]] && printf '\%s="\%s"\n' "$var" "${!var}" >> "$out"
  done
)

echo "Backup complete."
