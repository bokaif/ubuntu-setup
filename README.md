# ubuntu-setup

My Ubuntu 24.04 LTS config and setup scripts.

## What it sets up

- **GNOME & UI:** Dock layout, shortcuts, system settings, GTK3/GTK4 rounding, custom themes, icons, fonts, and wallpapers.
- **Tools:** `gnome-tweaks`, `gnome-shell-extension-manager`, `dconf-editor`, and Pano GIR dependencies.
- **Extensions:** Store extensions via `gext` plus local `seamless-corner@local` and `spotify-lyrics-bar@local`.
- **Audio:** PipeWire mic noise suppression with DeepFilterNet (`libdeep_filter_ladspa.so`).
- **Fingerprint:** `fprintd` enabled safely through `pam-auth-update`.
- **GRUB:** Graphite theme applied via `/etc/default/grub.d/99-custom-grub.cfg`.

## Install

```bash
sudo apt update && sudo apt install -y git
git clone [https://github.com/bokaif/ubuntu-setup.git](https://github.com/bokaif/ubuntu-setup.git)
cd ubuntu-setup
./install.sh
```

Reboot after running so Wayland loads the extensions and GRUB picks up the theme. Run `fprintd-enroll` if fingerprints aren't stored on the sensor.

## Update backup

```bash
./backup.sh
git add . && git commit -m "Update setup" && git push
```
