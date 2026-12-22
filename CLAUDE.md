# Regole per agenti

## Build Rust / Cargo
- Usa SEMPRE la cartella target di default del crate (`src-tauri/target`, `mobile/src-tauri/target`).
- NON impostare `CARGO_TARGET_DIR` verso cartelle nuove (es. `C:\fcw`, `C:\fct`, `C:\fcchk`): ogni cartella nuova ricompila tutto da zero (10-25 GB) e resta sul disco.
- Se serve davvero una target separata (lock occupato, path troppo lunghi), usa solo `C:\fc-target` e riusala sempre.
- Le cache `incremental` vecchie si puliscono da sole (ultime 4 varianti per crate) con `npm run tauri` e `scripts/cargo-env.ps1`; a mano: `npm run clean:incremental`.
- Non creare file temporanei in `C:\tmp` o nella root di `C:\`: usa `%TEMP%` e cancellali a fine sessione.
