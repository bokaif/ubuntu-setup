#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"

echo "==> 1. Installing core Ubuntu customization & hardware tools..."
sudo apt-get update
sudo apt-get install -y \
  git curl rsync zstd python3 dconf-cli pipx \
  gnome-tweaks gnome-shell-extension-manager gnome-browser-connector dconf-editor \
  fprintd libpam-fprintd gir1.2-gda-5.0 gir1.2-gsound-1.0

echo "==> 2. Enabling fingerprint authentication via PAM..."
sudo pam-auth-update --enable fprintd

echo "==> 3. Restoring themes, icons, fonts, GTK overrides, and wallpapers..."
for archive in themes.tar.zst icons.tar.zst fonts.tar.zst; do
  [[ -f "$REPO_DIR/appearance/archives/$archive" ]] && tar -C "$HOME" --zstd -xf "$REPO_DIR/appearance/archives/$archive"
done
fc-cache -fv

mkdir -p "$HOME/.config/gtk-3.0" "$HOME/.config/gtk-4.0"
[[ -d "$REPO_DIR/appearance/gtk-3.0" ]] && rsync -a "$REPO_DIR/appearance/gtk-3.0/" "$HOME/.config/gtk-3.0/"
[[ -d "$REPO_DIR/appearance/gtk-4.0" ]] && rsync -a "$REPO_DIR/appearance/gtk-4.0/" "$HOME/.config/gtk-4.0/"

WALL_DEST="$HOME/.local/share/backgrounds/my-setup"
mkdir -p "$WALL_DEST"
rsync -a --exclude="*.name" "$REPO_DIR/appearance/wallpapers/" "$WALL_DEST/" 2>/dev/null || true

echo "==> 4. Installing GNOME extensions..."
pipx ensurepath
export PATH="$HOME/.local/bin:$PATH"
pipx install --force gnome-extensions-cli

if [[ -s "$REPO_DIR/gnome/extensions.txt" ]]; then
  while IFS= read -r uuid; do
    [[ -z "$uuid" ]] && continue
    gext install "$uuid" || echo "Warning: failed to install $uuid"
  done < "$REPO_DIR/gnome/extensions.txt"
fi

EXT_DEST="$HOME/.local/share/gnome-shell/extensions"
mkdir -p "$EXT_DEST"
cp -a "$REPO_DIR/gnome/custom-extensions/"* "$EXT_DEST/" 2>/dev/null || true

echo "==> 5. Restoring PipeWire noise suppression..."
mkdir -p "$HOME/.config/pipewire" "$HOME/.local/lib/ladspa"
[[ -d "$REPO_DIR/audio/ladspa" ]] && rsync -a "$REPO_DIR/audio/ladspa/" "$HOME/.local/lib/ladspa/"
if [[ -d "$REPO_DIR/audio/pipewire" ]]; then
  rsync -a "$REPO_DIR/audio/pipewire/" "$HOME/.config/pipewire/"
  find "$HOME/.config/pipewire" -type f -name "*.conf" -exec sed -i "s|__HOME__|$HOME|g" {} +
fi
systemctl --user restart pipewire pipewire-pulse wireplumber || true

echo "==> 6. Applying GNOME dconf settings and wallpapers..."
for section in shell desktop mutter settings-daemon nautilus tweaks; do
  dump="$REPO_DIR/gnome/dconf/gnome-${section}.ini"
  [[ -f "$dump" ]] && sed "s|__HOME__|$HOME|g" "$dump" | dconf load "/org/gnome/$section/"
done
[[ -f "$REPO_DIR/gnome/dconf/gtk.ini" ]] && sed "s|__HOME__|$HOME|g" "$REPO_DIR/gnome/dconf/gtk.ini" | dconf load /org/gtk/

if [[ -f "$REPO_DIR/appearance/wallpapers/wallpaper-light.name" ]]; then
  gsettings set org.gnome.desktop.background picture-uri "file://$WALL_DEST/$(cat "$REPO_DIR/appearance/wallpapers/wallpaper-light.name")"
fi
if [[ -f "$REPO_DIR/appearance/wallpapers/wallpaper-dark.name" ]]; then
  gsettings set org.gnome.desktop.background picture-uri-dark "file://$WALL_DEST/$(cat "$REPO_DIR/appearance/wallpapers/wallpaper-dark.name")"
fi

echo "==> 7. Restoring custom GRUB theme..."
if [[ -s "$REPO_DIR/grub/99-custom-grub.cfg" ]]; then
  sudo mkdir -p /boot/grub/themes
  [[ -f "$REPO_DIR/grub/theme.tar.zst" ]] && sudo tar -C /boot/grub/themes --zstd -xf "$REPO_DIR/grub/theme.tar.zst"
  find "$REPO_DIR/grub" -maxdepth 1 -type f \( -iname "*.png" -o -iname "*.jpg" -o -iname "*.jpeg" -o -iname "*.tga" \) \
    -exec sudo cp -a {} /boot/grub/themes/ \;
  grep -q 'GRUB_DISABLE_OS_PROBER="false"' "$REPO_DIR/grub/99-custom-grub.cfg" && sudo apt-get install -y os-prober
  sudo cp "$REPO_DIR/grub/99-custom-grub.cfg" /etc/default/grub.d/99-custom-grub.cfg
  sudo update-grub
fi

echo "Setup complete! Reboot to load extensions and apply the GRUB theme."
