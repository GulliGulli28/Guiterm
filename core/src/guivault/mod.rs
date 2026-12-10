//! Client du serveur GuiVault — synchronisation chiffrée de bout en bout du
//! workspace et vaults partagés. Voir le dépôt GuiVault (`docs/ARCHITECTURE.md`
//! et `docs/SECURITY.md`) pour le modèle ; ici, ce que Guiterm en fait :
//!
//! - [`client`] : l'API HTTP, sans cryptographie.
//! - [`account`] : compte sur cette machine (état persistant, session, clés).
//! - [`entity`] : entités du workspace ↔ items chiffrés.
//! - [`sync`] : le moteur de réconciliation.
//! - [`manifest`] : le manifeste de chaque vault — vérifié au pull, réécrit à
//!   chaque écriture (`~/GuiVault/docs/MANIFESTE.md`).
//! - [`sharing`] : vaults partagés, membres, invitations, empreintes.
//! - [`transfer`] : déplacer des entités entre profil local, vault personnel
//!   et vaults partagés.
//! - [`browse`] : consulter tout le contenu du compte (secrets de l'interface
//!   web compris) pour copier/coller dans un terminal — sans passer par la
//!   synchro.
//! - [`aws`] : les accès AWS du coffre ↔ `~/.aws/config`.
//! - [`restricted`] : les éléments qu'un admin réserve à certains membres —
//!   ouverts et re-scellés sous leur clé propre, jamais celle du vault.
pub mod account;
pub mod aws;
pub mod browse;
pub mod client;
pub mod entity;
pub mod manifest;
pub mod restricted;
pub mod sharing;
pub mod sync;
pub mod transfer;

pub use account::{FingerprintTrust, KeyFrom, KnownAccount, LoginStep, Manager, Status, VaultSummary};
pub use sync::Report;
