//! Les éléments à lecture restreinte (`docs/DROITS.md` de GuiVault) : un
//! admin du vault réserve un élément à certains membres. Il est alors
//! scellé sous **sa propre clé**, enveloppée pour ses seuls lecteurs
//! (`wrap_item_key`). Le serveur le sert à tous avec `restricted`, et
//! l'enveloppe (`item_key`) à qui en est lecteur.
//!
//! Deux règles pour Guiterm : ouvrir un tel élément avec sa clé (jamais
//! celle du vault), et surtout **ne jamais le re-sceller sous la clé du
//! vault** — tous les membres le liraient, et le serveur ne peut pas le
//! voir. Qui n'en est pas lecteur ne l'a pas, ne le pousse pas et ne le
//! supprime pas.
use super::account::VaultInfo;
use guivault_crypto as gc;
use guivault_protocol::Item;

/// La clé sous laquelle cet item est scellé : celle du vault, ou sa clé
/// propre s'il est restreint. `None` : restreint, et on n'en est pas
/// lecteur (pas d'enveloppe, ou une qui ne s'ouvre pas).
pub fn key_of(account: &gc::UnlockedAccount, vault: &VaultInfo, item: &Item) -> Option<gc::SymmetricKey> {
    if !item.restricted {
        return Some(vault.key.clone());
    }
    let wrapped = item.item_key.as_ref()?;
    gc::unwrap_item_key(account, &vault.id.to_string(), &item.id.to_string(), wrapped)
        .ok()
        .map(|k| k.key)
}

/// Le JSON en clair d'un item, restreint ou non.
pub fn open(account: &gc::UnlockedAccount, vault: &VaultInfo, item: &Item) -> anyhow::Result<Vec<u8>> {
    let key = key_of(account, vault, item).ok_or_else(|| anyhow::anyhow!("élément à lecture restreinte : vous n'en êtes pas lecteur"))?;
    gc::open_item(&key, &vault.id.to_string(), &item.id.to_string(), &item.item_type, &item.ciphertext)
        .map_err(|e| anyhow::anyhow!("item illisible : {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use guivault_protocol::{Role, VaultKind};
    use uuid::Uuid;

    fn account() -> gc::UnlockedAccount {
        let private = gc::PrivateKey::from([7u8; 32]);
        gc::UnlockedAccount {
            user_key: gc::SymmetricKey::random(),
            keypair: gc::KeyPair {
                public: private.public_key(),
                private,
            },
        }
    }

    fn vault() -> VaultInfo {
        VaultInfo {
            id: Uuid::new_v4(),
            name: "Infra".into(),
            kind: VaultKind::Shared,
            role: Role::Writer,
            revision: 0,
            key: gc::SymmetricKey::random(),
            key_from: super::super::account::KeyFrom::Own,
        }
    }

    fn item(v: &VaultInfo, key: &gc::SymmetricKey, restricted: bool, item_key: Option<Vec<u8>>) -> Item {
        let id = Uuid::new_v4();
        Item {
            id,
            vault_id: v.id,
            item_type: "host".into(),
            revision: 1,
            ciphertext: gc::seal_item(key, &v.id.to_string(), &id.to_string(), "host", b"{}").unwrap(),
            deleted: false,
            restricted,
            item_key,
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        }
    }

    #[test]
    fn a_restricted_item_opens_with_its_own_key_and_only_for_its_readers() {
        let (me, v) = (account(), vault());
        // Non restreint : la clé du vault.
        let plain = item(&v, &v.key, false, None);
        assert_eq!(open(&me, &v, &plain).unwrap(), b"{}");
        // Restreint, avec notre enveloppe : sa clé propre.
        let own = gc::SymmetricKey::random();
        let mut it = item(&v, &own, true, None);
        it.item_key = Some(gc::wrap_item_key(&me.keypair, &me.keypair.public, &v.id.to_string(), &it.id.to_string(), &own).unwrap());
        assert_eq!(key_of(&me, &v, &it).unwrap().as_bytes(), own.as_bytes());
        assert_eq!(open(&me, &v, &it).unwrap(), b"{}");
        // Restreint sans enveloppe : fermé, même scellé sous la clé du vault.
        let closed = item(&v, &v.key, true, None);
        assert!(key_of(&me, &v, &closed).is_none());
        assert!(open(&me, &v, &closed).is_err());
    }
}
