use termius_core::sync_ext::MutexExt;
use crate::state::AppState;
use serde::Deserialize;
use std::collections::HashMap;
use tauri::State;
use termius_core::bulk_edit::{self, BulkEdit};
use termius_core::model::{
    AuthMethod, CustomIcon, EnvVar, Group, GroupId, Host, HostId, HostKind, KeyId,
    PersistentShellMode, PortForward, PortForwardId, PrivateKey, Snippet, SnippetId, Workspace,
};
use termius_core::store;
use termius_core::vault::{self, SecretKind};

#[tauri::command]
pub fn get_workspace(state: State<'_, AppState>) -> Workspace {
    state.workspace.lock_recover().clone()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveHostInput {
    pub id: Option<HostId>,
    pub label: String,
    #[serde(default)]
    pub kind: HostKind,
    pub address: String,
    pub port: u16,
    pub username: String,
    pub auth: AuthMethod,
    #[serde(default)]
    pub docker_via_host_id: Option<HostId>,
    pub jump_via: Vec<HostId>,
    #[serde(default)]
    pub proxy_command: Option<String>,
    pub group_id: Option<GroupId>,
    pub tags: Vec<String>,
    pub startup_snippets: Vec<SnippetId>,
    pub env_vars: Vec<EnvVar>,
    pub icon: Option<String>,
    /// Plaintext password or key passphrase, stored in the OS keychain — never
    /// persisted in workspace.json. Three states, because the form shows the
    /// stored value (see `get_host_secrets`) and the user may clear it:
    /// `None` leaves the slot alone, `Some("")` empties it, anything else
    /// replaces it.
    pub secret: Option<String>,
    #[serde(default)]
    pub keepalive_interval_secs: Option<u32>,
    #[serde(default)]
    pub agent_forward: bool,
    #[serde(default)]
    pub persistent_shell: PersistentShellMode,
    /// Le compte GuiVault (item `account`, même vault) dont l'utilisateur et
    /// le mot de passe sont la copie ; `None` : pas de compte.
    #[serde(default)]
    pub account_id: Option<uuid::Uuid>,
}

/// Ce que le formulaire décrit, posé sur `host` — les champs qu'il ne montre
/// pas (faits collectés, réglages venus d'ailleurs) restent ceux de l'hôte.
fn apply_input(host: &mut Host, input: SaveHostInput) {
    host.label = input.label;
    host.kind = input.kind;
    host.address = input.address;
    host.port = input.port;
    host.username = input.username;
    host.auth = input.auth;
    host.docker_via_host_id = input.docker_via_host_id;
    host.jump_via = input.jump_via;
    host.proxy_command = input.proxy_command;
    host.group_id = input.group_id;
    host.tags = input.tags;
    host.startup_snippets = input.startup_snippets;
    host.env_vars = input.env_vars;
    host.icon = input.icon;
    host.keepalive_interval_secs = input.keepalive_interval_secs;
    host.agent_forward = input.agent_forward;
    host.persistent_shell = input.persistent_shell;
    host.account_id = input.account_id;
}

/// « Tester la connexion » du formulaire : l'hôte tel qu'il est saisi, même
/// pas encore enregistré, avec le secret tapé. Rien n'est écrit — ni le
/// workspace, ni le coffre, ni `known_hosts.json` (voir
/// [`termius_core::ssh::test_connection`]).
#[tauri::command]
pub async fn test_host_connection(
    state: State<'_, AppState>,
    input: SaveHostInput,
) -> Result<termius_core::ssh::ConnectionTest, String> {
    if input.kind != HostKind::Ssh {
        return Err("Le test de connexion ne concerne que les hôtes SSH.".to_string());
    }
    let workspace = state.workspace.lock_recover().clone();
    let typed = input.secret.clone();
    let mut host = input
        .id
        .and_then(|id| workspace.host(id).cloned())
        .unwrap_or_else(|| Host::new(String::new(), String::new(), String::new()));
    apply_input(&mut host, input);
    Ok(termius_core::ssh::test_connection(&workspace, host, typed.as_deref()).await)
}

fn persist(workspace: &Workspace) -> Result<(), String> {
    store::save(workspace).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_host(state: State<'_, AppState>, input: SaveHostInput) -> Result<Workspace, String> {
    let mut workspace = state.workspace.lock_recover();

    // Captured before the overwrite: what used to be secret decides which
    // vault entries are now orphans. Read from the stored host rather than
    // from the form, which only knows the state it is submitting.
    let previously_secret: Vec<String> = input
        .id
        .and_then(|id| workspace.host(id))
        .map(|host| {
            host.env_vars
                .iter()
                .filter(|var| var.secret)
                .map(|var| var.key.clone())
                .collect()
        })
        .unwrap_or_default();

    let secret = input.secret.clone();
    let auth = input.auth.clone();
    let host_id = match input.id {
        Some(id) => {
            if let Some(host) = workspace.hosts.iter_mut().find(|h| h.id == id) {
                apply_input(host, input);
            }
            id
        }
        None => {
            let mut host = Host::new(String::new(), String::new(), String::new());
            apply_input(&mut host, input);
            let id = host.id;
            workspace.hosts.push(host);
            id
        }
    };

    // Secret env values leave the workspace here and go to the vault, so
    // `persist` below never sees them. Done after the host exists (created or
    // updated) because the vault key is scoped to its id.
    if let Some(host) = workspace.hosts.iter_mut().find(|h| h.id == host_id) {
        let (kept, to_store) = termius_core::model::split_env_secrets(std::mem::take(&mut host.env_vars));
        host.env_vars = kept;
        for (name, value) in to_store {
            // A failure here (locked vault) must not silently drop the value:
            // the variable would then be declared on the host and resolve to
            // nothing at session start, which looks like the feature is broken
            // rather than like the vault is locked.
            vault::store_env_var(host_id, &name, &value)
                .map_err(|e| format!("La variable {name} n'a pas pu être mise au coffre : {e}"))?;
        }
        // Anything that was a secret and no longer is — renamed, deleted, or
        // simply unticked — must not leave its value behind in the vault.
        for name in previously_secret {
            let still_secret = host.env_vars.iter().any(|v| v.secret && v.key == name);
            if !still_secret {
                let _ = vault::delete_env_var(host_id, &name);
            }
        }
    }

    // Clean up whichever per-host secret slot no longer applies to the (possibly
    // just-changed) auth method, so e.g. switching Password -> Agent doesn't leave
    // a stale password behind in the OS keychain indefinitely.
    match &auth {
        // Keyboard-interactive keeps its password slot for the same reason
        // `Password` does: it's offered automatically for the first hidden
        // prompt, so the user only types the second factor (see
        // `AuthMethod::KeyboardInteractive`'s doc comment).
        AuthMethod::Password | AuthMethod::KeyboardInteractive => {
            let _ = vault::delete(host_id, SecretKind::KeyPassphrase);
        }
        AuthMethod::PrivateKey { key_id: None, .. } => {
            let _ = vault::delete(host_id, SecretKind::Password);
        }
        AuthMethod::PrivateKey {
            key_id: Some(_), ..
        }
        | AuthMethod::Agent => {
            let _ = vault::delete(host_id, SecretKind::Password);
            let _ = vault::delete(host_id, SecretKind::KeyPassphrase);
        }
    }

    if let Some(secret) = secret {
        // Only the slot the auth method uses; keychain keys carry their own
        // passphrase under their key id, so a host referencing one has none.
        let slot = match &auth {
            AuthMethod::Password | AuthMethod::KeyboardInteractive => Some(SecretKind::Password),
            AuthMethod::PrivateKey { key_id: None, .. } => Some(SecretKind::KeyPassphrase),
            AuthMethod::PrivateKey { key_id: Some(_), .. } | AuthMethod::Agent => None,
        };
        if let Some(slot) = slot {
            // The host is saved below whether or not this succeeds, but a
            // failure (locked vault) must reach the user: silently keeping the
            // old password while the form said "saved" is exactly the bug that
            // makes "changing the password does nothing" impossible to
            // diagnose from the interface.
            write_secret(host_id, slot, &secret)
                .map_err(|e| format!("{} : {e}", secret_label(slot)))?;
        }
    }

    persist(&workspace)?;
    Ok(workspace.clone())
}

/// An empty value empties the slot: the form shows the stored secret, so an
/// empty field is a decision, not an omission.
fn write_secret(id: HostId, kind: SecretKind, secret: &str) -> anyhow::Result<()> {
    if secret.is_empty() {
        vault::delete(id, kind)
    } else {
        vault::store(id, kind, secret)
    }
}

fn secret_label(kind: SecretKind) -> &'static str {
    match kind {
        SecretKind::Password => "Le mot de passe n'a pas pu être enregistré",
        SecretKind::KeyPassphrase => "La passphrase n'a pas pu être enregistrée",
        SecretKind::SqlPassword => "Le mot de passe SQL n'a pas pu être enregistré",
    }
}

/// What the vault holds for one host, so the form can show it (behind an
/// eye button) instead of an empty field that looks the same whether a
/// password is stored, wrong, or missing. Both slots are read regardless of
/// the current auth method: the form switches between them as the user
/// changes the method. Fails when the master vault is locked — the form then
/// says so rather than showing an empty field as if nothing were stored.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostSecrets {
    pub password: Option<String>,
    pub passphrase: Option<String>,
}

#[tauri::command]
pub fn get_host_secrets(host_id: HostId) -> Result<HostSecrets, String> {
    Ok(HostSecrets {
        password: vault::load(host_id, SecretKind::Password).map_err(|e| e.to_string())?,
        passphrase: vault::load(host_id, SecretKind::KeyPassphrase).map_err(|e| e.to_string())?,
    })
}

#[tauri::command]
pub fn add_private_key(
    state: State<'_, AppState>,
    name: String,
    path: String,
    passphrase: Option<String>,
) -> Result<Workspace, String> {
    let mut workspace = state.workspace.lock_recover();
    let content = std::fs::read_to_string(&path)
        .map_err(|e| format!("Impossible de lire la clé «{}» : {}", path, e))?;
    let id = KeyId::new_v4();
    // When the master vault is unlocked, the key content is stored encrypted
    // there instead of in cleartext in workspace.json.
    let in_vault = vault::is_unlocked();
    if in_vault {
        vault::store_key_content(id, &content).map_err(|e| e.to_string())?;
    }
    let key = PrivateKey {
        id,
        name,
        path,
        content: if in_vault { None } else { Some(content) },
    };
    if let Some(pp) = passphrase.filter(|s| !s.is_empty()) {
        let _ = vault::store(key.id, vault::SecretKind::KeyPassphrase, &pp);
    }
    workspace.keychain.push(key);
    persist(&workspace)?;
    Ok(workspace.clone())
}

/// Applies one edit to several hosts at once.
///
/// See [`termius_core::bulk_edit`] for why the payload is a set of chosen
/// fields rather than a form: a write across fifty hosts is not something
/// anyone undoes by hand, so anything not explicitly chosen is left alone.
///
/// A batch `secret` is stored only where the new auth method has a slot for
/// it, exactly as `save_host` does — and only when the auth itself is being
/// changed, since a password means nothing without the method it belongs to.
#[tauri::command]
pub fn bulk_edit_hosts(
    state: State<'_, AppState>,
    host_ids: Vec<HostId>,
    edit: BulkEdit,
    secret: Option<String>,
) -> Result<Workspace, String> {
    if host_ids.is_empty() {
        return Err("Choisir au moins un hôte.".to_string());
    }
    if edit.is_empty() {
        return Err("Aucune modification demandée.".to_string());
    }
    let mut workspace = state.workspace.lock_recover();
    let changed = bulk_edit::apply(&mut workspace, &host_ids, &edit);

    if let (Some(auth), Some(secret)) = (&edit.auth, secret.filter(|s| !s.is_empty())) {
        for id in &changed {
            match auth {
                AuthMethod::Password | AuthMethod::KeyboardInteractive => {
                    let _ = vault::store(*id, SecretKind::Password, &secret);
                }
                AuthMethod::PrivateKey { key_id: None, .. } => {
                    let _ = vault::store(*id, SecretKind::KeyPassphrase, &secret);
                }
                _ => {}
            }
        }
    }
    persist(&workspace)?;
    Ok(workspace.clone())
}

/// Key id → labels of the hosts that authenticate with it.
///
/// What the keychain panel shows next to each key, and what its confirmation
/// names before a deletion. See `model::hosts_by_key` for why only keys
/// referenced by id count.
#[tauri::command]
pub fn list_key_usage(state: State<'_, AppState>) -> HashMap<KeyId, Vec<String>> {
    termius_core::model::hosts_by_key(&state.workspace.lock_recover())
}

#[tauri::command]
pub fn delete_private_key(state: State<'_, AppState>, key_id: KeyId) -> Result<Workspace, String> {
    let mut workspace = state.workspace.lock_recover();
    workspace.keychain.retain(|k| k.id != key_id);
    let _ = vault::delete(key_id, vault::SecretKind::KeyPassphrase);
    let _ = vault::delete_key_content(key_id);
    persist(&workspace)?;
    Ok(workspace.clone())
}

#[tauri::command]
pub fn rename_private_key(
    state: State<'_, AppState>,
    key_id: KeyId,
    name: String,
) -> Result<Workspace, String> {
    let mut workspace = state.workspace.lock_recover();
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("Le nom ne peut pas être vide".to_string());
    }
    if let Some(key) = workspace.keychain.iter_mut().find(|k| k.id == key_id) {
        key.name = name;
    }
    persist(&workspace)?;
    Ok(workspace.clone())
}

#[tauri::command]
pub fn add_custom_icon(
    state: State<'_, AppState>,
    name: String,
    data_url: String,
) -> Result<Workspace, String> {
    let mut workspace = state.workspace.lock_recover();
    let id = uuid::Uuid::new_v4().to_string();
    workspace
        .custom_icons
        .push(CustomIcon { id, name, data_url });
    persist(&workspace)?;
    Ok(workspace.clone())
}

#[tauri::command]
pub fn delete_custom_icon(
    state: State<'_, AppState>,
    icon_id: String,
) -> Result<Workspace, String> {
    let mut workspace = state.workspace.lock_recover();
    for host in &mut workspace.hosts {
        if host.icon.as_deref() == Some(&icon_id) {
            host.icon = None;
        }
    }
    for group in &mut workspace.groups {
        if group.icon.as_deref() == Some(&icon_id) {
            group.icon = None;
        }
    }
    workspace.custom_icons.retain(|i| i.id != icon_id);
    persist(&workspace)?;
    Ok(workspace.clone())
}

#[tauri::command]
pub fn read_icon_file(path: String) -> Result<String, String> {
    use base64::Engine;
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    if bytes.len() > 2 * 1024 * 1024 {
        return Err("L'image doit faire moins de 2 Mo".to_string());
    }
    let ext = std::path::Path::new(&path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "webp" => "image/webp",
        _ => "image/png",
    };
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(format!("data:{};base64,{}", mime, b64))
}

#[tauri::command]
pub async fn check_host_status(
    state: State<'_, AppState>,
    host_id: HostId,
) -> Result<bool, String> {
    let workspace = state.workspace.lock_recover().clone();
    Ok(termius_core::ssh::probe(&workspace, host_id).await)
}

#[tauri::command]
pub fn delete_host(state: State<'_, AppState>, host_id: HostId) -> Result<Workspace, String> {
    let mut workspace = state.workspace.lock_recover();
    // Read before the host goes: its secret variables are named on it, and
    // nothing else records they exist — dropping the host first would leave
    // them in the vault forever, unreachable and undeletable.
    let secret_env: Vec<String> = workspace
        .host(host_id)
        .map(|host| {
            host.env_vars
                .iter()
                .filter(|var| var.secret)
                .map(|var| var.key.clone())
                .collect()
        })
        .unwrap_or_default();
    workspace.hosts.retain(|h| h.id != host_id);
    for host in &mut workspace.hosts {
        host.jump_via.retain(|&jid| jid != host_id);
    }
    let _ = vault::delete(host_id, SecretKind::Password);
    let _ = vault::delete(host_id, SecretKind::KeyPassphrase);
    for name in secret_env {
        let _ = vault::delete_env_var(host_id, &name);
    }
    persist(&workspace)?;
    Ok(workspace.clone())
}

/// Copie un hôte (voir `Workspace::duplicate_host`) **avec ses secrets** :
/// mot de passe ou passphrase, et variables d'environnement secrètes. Ils
/// vivent dans le coffre sous l'id de l'hôte, d'où cette commande — le
/// formulaire ne relit pas une variable secrète, il ne pourrait pas la
/// recopier. Rend le workspace ; la copie est l'hôte qui suit l'original.
#[tauri::command]
pub fn duplicate_host(state: State<'_, AppState>, host_id: HostId, keep_vault: bool) -> Result<Workspace, String> {
    let mut workspace = state.workspace.lock_recover();
    let copy_id = workspace
        .duplicate_host(host_id, keep_vault)
        .ok_or_else(|| "Cet hôte n'existe plus.".to_string())?;
    let secret_env: Vec<String> = workspace
        .host(host_id)
        .map(|host| host.env_vars.iter().filter(|v| v.secret).map(|v| v.key.clone()).collect())
        .unwrap_or_default();
    // Un secret qu'on ne peut pas recopier (coffre verrouillé) annule la
    // copie plutôt que de la laisser sans mot de passe : elle échouerait à la
    // première connexion sans rien qui dise pourquoi.
    let copied = copy_host_secrets(host_id, copy_id, &secret_env);
    if let Err(e) = copied {
        workspace.hosts.retain(|h| h.id != copy_id);
        workspace.vault_bindings.remove(&copy_id);
        let _ = vault::delete(copy_id, SecretKind::Password);
        let _ = vault::delete(copy_id, SecretKind::KeyPassphrase);
        for name in &secret_env {
            let _ = vault::delete_env_var(copy_id, name);
        }
        return Err(format!("La copie n'a pas pu reprendre les secrets de l'hôte. {e}"));
    }
    persist(&workspace)?;
    Ok(workspace.clone())
}

/// Recopie les secrets du coffre d'un hôte sous l'id d'un autre.
fn copy_host_secrets(from: HostId, to: HostId, secret_env: &[String]) -> Result<(), String> {
    for kind in [SecretKind::Password, SecretKind::KeyPassphrase] {
        if let Some(secret) = vault::load(from, kind).map_err(|e| format!("{} : {e}", secret_label(kind)))? {
            vault::store(to, kind, &secret).map_err(|e| format!("{} : {e}", secret_label(kind)))?;
        }
    }
    for name in secret_env {
        if let Some(value) = vault::load_env_var(from, name).map_err(|e| format!("La variable {name} : {e}"))? {
            vault::store_env_var(to, name, &value).map_err(|e| format!("La variable {name} : {e}"))?;
        }
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveGroupInput {
    pub id: Option<GroupId>,
    pub name: String,
    pub parent_id: Option<GroupId>,
    pub icon: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
}

/// Whether setting `group_id`'s parent to `new_parent_id` would create a cycle
/// (a group can't end up being its own ancestor).
fn would_create_group_cycle(
    workspace: &Workspace,
    group_id: GroupId,
    new_parent_id: Option<GroupId>,
) -> bool {
    let mut current = new_parent_id;
    let mut seen = std::collections::HashSet::new();
    while let Some(id) = current {
        if id == group_id || !seen.insert(id) {
            return true;
        }
        current = workspace
            .groups
            .iter()
            .find(|g| g.id == id)
            .and_then(|g| g.parent_id);
    }
    false
}

#[tauri::command]
pub fn save_group(state: State<'_, AppState>, input: SaveGroupInput) -> Result<Workspace, String> {
    let mut workspace = state.workspace.lock_recover();
    match input.id {
        Some(id) => {
            if would_create_group_cycle(&workspace, id, input.parent_id) {
                return Err("un dossier ne peut pas être son propre parent".to_string());
            }
            if let Some(group) = workspace.groups.iter_mut().find(|g| g.id == id) {
                group.name = input.name;
                group.parent_id = input.parent_id;
                group.icon = input.icon.clone();
                group.color = input.color.clone();
            }
        }
        None => workspace.groups.push(Group {
            id: GroupId::new_v4(),
            name: input.name,
            parent_id: input.parent_id,
            icon: input.icon,
            color: input.color,
        }),
    }
    persist(&workspace)?;
    Ok(workspace.clone())
}

#[tauri::command]
pub fn delete_group(state: State<'_, AppState>, group_id: GroupId) -> Result<Workspace, String> {
    let mut workspace = state.workspace.lock_recover();
    let parent_id = workspace
        .groups
        .iter()
        .find(|g| g.id == group_id)
        .and_then(|g| g.parent_id);
    // Re-parent child groups and hosts up to the deleted group's parent instead
    // of leaving them dangling on a removed group.
    for group in &mut workspace.groups {
        if group.parent_id == Some(group_id) {
            group.parent_id = parent_id;
        }
    }
    for host in &mut workspace.hosts {
        if host.group_id == Some(group_id) {
            host.group_id = parent_id;
        }
    }
    workspace.groups.retain(|g| g.id != group_id);
    persist(&workspace)?;
    Ok(workspace.clone())
}

#[tauri::command]
pub fn add_snippet(
    state: State<'_, AppState>,
    name: String,
    command: String,
) -> Result<Workspace, String> {
    let mut workspace = state.workspace.lock_recover();
    workspace.snippets.push(Snippet {
        id: SnippetId::new_v4(),
        name,
        command,
        tags: Vec::new(),
        adaptive: false,
    });
    persist(&workspace)?;
    Ok(workspace.clone())
}

#[tauri::command]
pub fn update_snippet(
    state: State<'_, AppState>,
    snippet_id: SnippetId,
    name: String,
    command: String,
) -> Result<Workspace, String> {
    let mut workspace = state.workspace.lock_recover();
    if let Some(snippet) = workspace.snippets.iter_mut().find(|s| s.id == snippet_id) {
        snippet.name = name;
        snippet.command = command;
    }
    persist(&workspace)?;
    Ok(workspace.clone())
}

#[tauri::command]
pub fn delete_snippet(
    state: State<'_, AppState>,
    snippet_id: SnippetId,
) -> Result<Workspace, String> {
    let mut workspace = state.workspace.lock_recover();
    workspace.snippets.retain(|s| s.id != snippet_id);
    persist(&workspace)?;
    Ok(workspace.clone())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddForwardInput {
    pub host_id: HostId,
    pub kind: termius_core::model::PortForwardKind,
    pub bind_address: String,
    pub bind_port: u16,
    pub dest_address: String,
    pub dest_port: u16,
}

#[tauri::command]
pub fn add_forward(
    state: State<'_, AppState>,
    input: AddForwardInput,
) -> Result<Workspace, String> {
    let mut workspace = state.workspace.lock_recover();
    workspace.port_forwards.push(PortForward {
        id: PortForwardId::new_v4(),
        host_id: input.host_id,
        kind: input.kind,
        bind_address: input.bind_address,
        bind_port: input.bind_port,
        dest_address: input.dest_address,
        dest_port: input.dest_port,
    });
    persist(&workspace)?;
    Ok(workspace.clone())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateForwardInput {
    pub id: PortForwardId,
    pub host_id: HostId,
    pub kind: termius_core::model::PortForwardKind,
    pub bind_address: String,
    pub bind_port: u16,
    pub dest_address: String,
    pub dest_port: u16,
}

/// Modifie un tunnel déjà enregistré, en arrêtant d'abord la session en cours
/// s'il y en a une.
///
/// **L'arrêt n'est pas optionnel** : un tunnel qui tourne porte un listener lié
/// à l'ancienne adresse et à l'ancien port, et le laisser vivre ferait mentir
/// la fiche affichée — on lirait la nouvelle configuration au-dessus d'un
/// tunnel qui achemine encore l'ancienne. Même raison que dans
/// [`delete_forward`], qui arrête pour la même cause.
///
/// Le redémarrage est laissé à l'appelant plutôt que fait ici : un port déjà
/// pris ou un hôte injoignable doit se signaler comme un échec de démarrage,
/// pas comme un échec d'enregistrement d'une modification qui, elle, a bien été
/// écrite.
#[tauri::command]
pub async fn update_forward(
    state: State<'_, AppState>,
    input: UpdateForwardInput,
) -> Result<Workspace, String> {
    let session = state.forwards.lock_recover().remove(&input.id);
    if let Some(session) = session {
        session.active.stop(&session.connection).await;
    }

    let mut workspace = state.workspace.lock_recover();
    let forward = workspace
        .port_forwards
        .iter_mut()
        .find(|f| f.id == input.id)
        .ok_or_else(|| "tunnel inconnu".to_string())?;
    forward.host_id = input.host_id;
    forward.kind = input.kind;
    forward.bind_address = input.bind_address;
    forward.bind_port = input.bind_port;
    forward.dest_address = input.dest_address;
    forward.dest_port = input.dest_port;

    persist(&workspace)?;
    Ok(workspace.clone())
}

#[tauri::command]
pub async fn delete_forward(
    state: State<'_, AppState>,
    forward_id: PortForwardId,
) -> Result<Workspace, String> {
    let session = state
        .forwards
        .lock_recover()
        .remove(&forward_id);
    if let Some(session) = session {
        session.active.stop(&session.connection).await;
    }
    let mut workspace = state.workspace.lock_recover();
    workspace.port_forwards.retain(|f| f.id != forward_id);
    persist(&workspace)?;
    Ok(workspace.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    // Through the real secret backend (keychain, or its in-memory fallback),
    // like `core::vault`'s own tests: a random id per test, cleaned up after.
    // This is the write side of "I changed the password and saved, but the
    // connection still used the old one" — `ssh::authenticate` reads the
    // same slot.

    #[test]
    fn a_new_value_replaces_the_stored_one() {
        let id = Uuid::new_v4();
        write_secret(id, SecretKind::Password, "ancien").unwrap();
        write_secret(id, SecretKind::Password, "nouveau").unwrap();
        assert_eq!(vault::load(id, SecretKind::Password).unwrap().as_deref(), Some("nouveau"));
        let _ = vault::delete(id, SecretKind::Password);
    }

    #[test]
    fn an_empty_value_empties_the_slot() {
        let id = Uuid::new_v4();
        write_secret(id, SecretKind::Password, "ancien").unwrap();
        write_secret(id, SecretKind::Password, "").unwrap();
        assert_eq!(vault::load(id, SecretKind::Password).unwrap(), None);
    }

    #[test]
    fn get_host_secrets_reports_both_slots() {
        let id = Uuid::new_v4();
        write_secret(id, SecretKind::KeyPassphrase, "sésame").unwrap();
        let s = get_host_secrets(id).unwrap();
        assert_eq!(s.password, None);
        assert_eq!(s.passphrase.as_deref(), Some("sésame"));
        let _ = vault::delete(id, SecretKind::KeyPassphrase);
    }
}
