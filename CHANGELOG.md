# Changelog

Notable user-facing changes to Guiterm, in the
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) style. Versions
correspond to the `v*` tags described in `RELEASING.md`.

This changelog starts 2026-07-21 — for earlier versions, see
[GitHub Releases](https://github.com/GulliGulli28/Guiterm/releases).

## [Unreleased]

### Fixed

- **Bases MySQL** : une requête échouait dès qu'un schéma était choisi
  (« This command is not supported in the prepared statement protocol »),
  l'export aussi ; et face à MySQL 8.4, la liste des tables restait vide.
- **Bases MySQL** : une colonne `TIMESTAMP` s'affichait vide, et une durée
  `TIME` négative sans son signe ou, au-delà de 24 heures, vide. Les
  `TIMESTAMP` sont montrées en UTC.

### Security

- **Bases SQLite** : ouvrir une base piégée accompagnée de son fichier
  `-wal` pouvait afficher des fragments de la mémoire de Guiterm
  (RUSTSEC-2026-0459, `sqlx` 0.9).

## [4.3.0] - 2026-12-10

### Added

- **Formulaire d'hôte : « Tester la connexion ».** Se connecte avec ce qui
  est saisi, même avant d'enregistrer, et avec le mot de passe tapé — sans
  rien garder : ni l'hôte, ni le secret, ni la clé de l'hôte. Une réussite
  donne la durée et l'empreinte (déjà connue ou nouvelle) ; un échec nomme
  l'étape (nom, port, poignée de main, clé de l'hôte, authentification,
  bastion) et ouvre la section du formulaire qui peut le corriger.
- **Formulaire d'hôte : l'équivalent en ligne de commande**, copiable, mis à
  jour à chaque champ. « Copier la commande ssh » du menu d'un hôte reprend
  désormais aussi la clé, le certificat, la commande de proxy, le transfert
  d'agent et le keepalive.
- **Connexions de base de données rangées dans un dossier** : le formulaire
  a un champ Dossier, et le panneau Bases affiche le dossier de chaque
  connexion.

- **Réglages : une recherche** qui trouve un réglage de n'importe quelle
  catégorie et y mène.
- **Clés et empreintes : le détail d'une clé** (type, empreinte, clé
  publique, hôtes qui l'utilisent, installation sur un hôte) et l'empreinte
  SHA-256 de chaque hôte connu, telle que `ssh-keygen -lf` l'affiche.
- **Formulaire d'hôte : un compte GuiVault** du vault de l'hôte se choisit à
  côté de l'utilisateur. L'utilisateur et le mot de passe en sont repris, et
  le suivent quand le compte change dans GuiVault ; « × » le détache.
- **GuiVault : éléments à lecture restreinte.** Un hôte (ou un autre
  élément) qu'un admin du vault réserve à certains membres s'ouvre et se
  modifie avec sa clé propre ; pour qui n'en est pas lecteur, il disparaît
  d'ici sans être supprimé du vault. Le panneau GuiVault montre aussi les
  comptes enregistrés.

### Changed

- **Réglages, Activité, Clés et empreintes, Cloud et GuiVault s'ouvrent en
  page**, dans un onglet unique et sur toute la largeur, au lieu de
  s'empiler dans la barre latérale ; le panneau latéral se replie tant
  qu'une page est affichée. Les panneaux Clés et Known Hosts sont réunis
  dans la page Clés et empreintes (avec l'agent SSH) : le bouton
  « Empreintes » quitte la barre, donc `Alt+9` ouvre désormais Runbooks et
  `Alt+0` Réseau. L'Activité devient un tableau, GuiVault montre ses vaults
  en cartes et la fiche d'un vault en onglets (Contenu, Membres, Sécurité).
- **Les formulaires d'hôte, de dossier et de connexion s'ouvrent dans un
  tiroir** par-dessus la zone principale, au lieu de la colonne de droite.
  Le formulaire d'hôte est découpé en sections (Connexion, Authentification,
  Réseau, Session, Organisation), chacune résumée dans la navigation ; une
  erreur ouvre la section du champ en cause. Échap annule, Ctrl+S
  enregistre.

### Fixed

- **Clés d'hôtes** : deux connexions simultanées vers deux hôtes encore
  inconnus (onglets rouverts au lancement, par exemple) pouvaient effacer
  l'approbation de l'une — l'hôte repassait pour inconnu à la connexion
  suivante.
- **Formulaire d'un hôte RDP** : il proposait encore « Transférer l'agent
  SSH » et parlait du client RDP du système, retiré depuis.
- **Formulaire de connexion de base de données** : enregistrer effaçait les
  étiquettes de la connexion (posées par un import AWS, par exemple).
- **Formulaire d'hôte** : un clic dans le vide d'une liste (bastions,
  snippets, variables) déclenchait son premier bouton (« Monter »).

- **GuiVault** : une modification refusée pour un élément précis (droit
  d'écriture retiré par un admin du vault) arrêtait toute la
  synchronisation ; elle est maintenant signalée, comme dans un vault en
  lecture seule, et le reste part. Un hôte lié à un compte par l'interface
  web perdait ce lien quand Guiterm le réécrivait. Renouveler la clé d'un
  vault qui a des éléments restreints échouait, et effaçait le nom de ses
  groupes.
- **SSH, serveurs à `MaxSessions` bas** : ouvrir un canal (terminal, SFTP,
  commande) juste après en avoir refermé un pouvait être refusé à tort
  (« limite MaxSessions de sshd atteinte ? ») — `sshd` ne libère la place
  qu'au tour suivant de sa boucle. L'ouverture est réessayée brièvement avant
  de conclure que la connexion est pleine.
- **GuiVault** : une modification refusée par les droits d'un élément
  arrêtait toute la synchronisation ; elle est signalée et le reste part.
- **GuiVault** : changer la clé d'un vault échouait dès qu'il contenait un
  élément à lecture restreinte.

### Security

- **GuiVault, lecture restreinte** : si un hôte devenait restreint pendant
  qu'on le modifiait ici, Guiterm pouvait le réécrire sous la clé du vault,
  que tous ses membres ont. Un élément restreint garde maintenant toujours
  sa clé propre.
- **SSH** : un serveur hostile pouvait envoyer des messages pour des canaux
  jamais ouverts (RUSTSEC-2026-0492, `russh` 0.65). Un canal que Guiterm n'a
  pas demandé est refusé.
- **Dépendances** : mises à jour pour les avis publiés depuis la 4.2.0, y
  compris celles du module RDP.

## [4.2.0] - 2026-10-20

Un agent SSH adossé au trousseau, et GuiVault qui ne fait plus confiance à
son serveur : paramètres de dérivation contrôlés, clés de vault
authentifiées, retours en arrière détectés, manifeste de vault vérifié. Et
deux correctifs : les serveurs SSH durcis (`MaxSessions` bas), et
l'extraction des archives `.zip`.

### Added

- **Agent SSH adossé au trousseau** (Paramètres › Agent SSH, éteint par
  défaut) : `ssh`, `git`, `scp` lancés hors de Guiterm signent avec les clés
  du trousseau, qui ne quittent jamais l'application. Chaque usage est
  confirmé — ou une fois par clé pour 10 minutes — en disant ce qui est signé
  (une connexion SSH, à quel hôte et sous quel utilisateur ; un commit Git) et
  quel programme le demande (sous Linux et macOS). Quand le client annonce son serveur (OpenSSH
  8.9 et plus), l'agent le reconnaît à sa clé d'hôte et ne présente que la
  clé de cet hôte : fini les « Too many authentication failures ». Signer
  ses commits Git (`gpg.format ssh`) passe par lui, la configuration est à
  copier depuis le réglage. Socket Unix (Linux, macOS), tube nommé
  (Windows). Les clés se cochent une à une ; rien ne s'y ajoute par le
  protocole.

### Fixed

- **SSH : sur un serveur à `MaxSessions` bas, passer en root dans le
  panneau de transfert finissait par bloquer tout l'hôte.** Le shell root
  n'était jamais refermé côté serveur — ni en redescendant, ni à la
  fermeture du panneau — et gardait sa place ; au deuxième passage, avec le
  terminal et le SFTP ouverts, un serveur réglé à 3 sessions refusait, et
  plus aucun onglet SSH ne s'ouvrait vers cet hôte (« Failed to open
  channel »), parce que la connexion pleine continuait d'être partagée. Le
  shell root est maintenant fermé, une connexion pleine n'est plus
  redistribuée (les nouveaux onglets en ouvrent une autre), et si la limite
  est atteinte malgré tout, le message le dit en nommant `MaxSessions`.
- **GuiVault : une entité modifiée puis supprimée d'une synchro à l'autre
  revenait.** Sa propre écriture, relue à la synchro suivante, passait pour
  une nouveauté du serveur et annulait la suppression locale. Une version
  déjà connue telle quelle (même révision) n'apprend plus rien à la
  synchronisation.

### Changed

- **GuiVault : compatible avec l'accès d'urgence et les liens de partage**
  que le serveur propose désormais (réglés dans son interface web). Une
  rotation de clé faite depuis Guiterm laisse « à renouveler » les clés
  confiées aux contacts d'urgence du vault ; l'interface web du
  propriétaire les refait d'elle-même. Les notifications d'accès d'urgence
  ne déclenchent plus de synchronisation.
- **GuiVault : corbeille et historique.** Le serveur garde désormais les
  versions précédentes des éléments (chiffrées) et une corbeille ; Guiterm
  n'y met pas ce qui ne fait que changer de vault (déplacement, copie en
  trop), et sa rotation de clé re-chiffre l'historique au lieu de le
  perdre. La corbeille et l'historique se consultent dans l'interface web.

### Security

- **Décompresser une archive `.zip` piégée pouvait écrire hors du dossier
  choisi.** La bibliothèque `zip` recréait tels quels les liens symboliques
  de l'archive, même pointant ailleurs sur le disque, et y appliquait les
  permissions (bits SUID compris). Passée en version 9, qui les confine. Le
  module de mise à jour n'embarque plus du tout l'ancienne version (il ne
  s'en servait pas pour les installeurs que Guiterm publie). Au passage,
  `rustls` et `quinn-proto` montent à leurs versions corrigées.
- **GuiVault : paramètres de dérivation contrôlés avant la connexion.** Le
  serveur dicte les paramètres Argon2id au moment de la connexion ; un
  serveur compromis pouvait les abaisser pour rendre la clé envoyée assez
  bon marché à casser, et retrouver le mot de passe maître hors ligne.
  Guiterm refuse maintenant de dériver sous le minimum de l'OWASP (19 Mio,
  2 passes) et, au-dessus, retient ceux de la dernière connexion réussie
  sur cette machine : un serveur qui les fait baisser voit la connexion
  (et le changement de mot de passe) refusée avant que rien ne parte.
- **GuiVault : un vault revenu en arrière suspend sa synchronisation.** La
  révision d'un vault ne fait que monter sur le serveur ; s'il en annonce
  une plus basse que celle déjà vue d'ici — base restaurée depuis une
  sauvegarde, ou serveur qui sert une ancienne version —, Guiterm le
  signale, marque le vault « suspendu » et n'y envoie ni n'en reçoit plus
  rien. Jusqu'ici, il cessait simplement d'en tirer quoi que ce soit, et
  manquait en silence les écritures suivantes. « Reprendre la
  synchronisation… » (panneau GuiVault) fait foi de ce poste : ses versions
  sont renvoyées, ce que le serveur a perdu est recréé, ce qui a été
  supprimé ici l'est là-bas.
- **GuiVault : le manifeste de vault, vérifié et entretenu.** Un serveur
  compromis pouvait, sans rien déchiffrer, resservir l'ancienne version d'une
  entité (un ancien mot de passe qui revient), en faire disparaître une, ou
  ressusciter une entité supprimée. Les vaults peuvent désormais porter un
  manifeste — la liste chiffrée de ce qu'ils contiennent, que le serveur ne
  sait pas contrefaire. Guiterm le vérifie à chaque synchronisation (secrets
  de l'interface web compris) et le réécrit avec chacune de ses écritures ; un
  vault qui ne lui correspond plus est suspendu comme un vault revenu en
  arrière, l'alerte dit quelle entité est en cause, et la reprise réécrit le
  manifeste d'après le serveur avant de renvoyer les versions de ce poste.
  C'est l'interface web de GuiVault qui l'active sur un vault ; **à partir de
  là, seul un Guiterm à jour peut écrire dans ce vault.**
- **GuiVault : on sait qui vous a remis la clé d'un vault.** Les clés de
  vault voyageaient dans des boîtes scellées anonymes, que le serveur
  pouvait fabriquer lui-même — pour faire rejoindre un vault dont il tient
  la clé. Elles sont désormais authentifiées par la clé de qui les envoie
  (création, invitation, rotation) : le panneau GuiVault montre, dans la
  fiche d'un vault, qui a remis la clé avec son empreinte à vérifier, et
  marque « clé non vérifiée » dans la liste tant qu'elle ne l'est pas. Les
  anciennes enveloppes se lisent toujours. **Demande un serveur GuiVault à
  jour.** Dès l'invitation, avant d'accepter : l'empreinte de qui remet la
  clé, et « Accepter » désactivé si l'enveloppe ne s'ouvre pas ou vient
  d'une autre clé que celle déjà vérifiée pour l'inviteur.

## [4.1.0] - 2026-09-22

Deux chantiers : les secrets de GuiVault deviennent collables dans un
terminal, et toute l'application devient pilotable au clavier.

### Added

- **Coller depuis GuiVault.** Un bouton dans la barre d'onglets (à côté de
  la diffusion) ou **Ctrl+Maj+G** ouvre, à droite du terminal actif,
  l'arborescence des vaults du compte — y compris les identifiants, notes,
  cartes et identités écrits par l'interface web et l'extension de GuiVault,
  que Guiterm ne synchronise pas mais sait maintenant lire. Une section par
  vault, les dossiers repliables, des filtres par type et une recherche
  (nom, dossier, utilisateur, adresse, site, tag). Un item déplié montre ses
  champs avec leurs valeurs, les secrets masqués et révélables ; par champ :
  **Copier** (effacé du presse-papiers au bout de 30 s), **Coller** dans le
  terminal, **Coller puis Entrée**. Le code TOTP d'un identifiant s'affiche
  en direct avec son compte à rebours — pour une invite MFA. Un hôte offre
  en plus sa commande `ssh` prête à coller.

  Tout se fait au clavier : dans le panneau, ↑/↓ parcourent items et champs,
  Entrée colle, Maj+Entrée colle puis Entrée, Ctrl+C copie, Espace révèle ;
  et **Ctrl+Maj+P** ouvre la palette sur les items puis sur les actions de
  celui choisi, sans quitter le terminal des yeux. Les deux raccourcis se
  changent dans les paramètres.

  Les valeurs sont déchiffrées une par une, au moment où on les demande ;
  le panneau montre toujours le compte connecté, même en vue « Cet
  appareil ».

- **Navigation au clavier de toute l'application.** Quatre zones — la bande
  de boutons, le panneau latéral, le contenu, la colonne de droite :
  **F6** / **Maj+F6** en font le tour, **Ctrl+Maj+Espace** va droit au
  terminal d'où que l'on soit, et **Échap** dans une liste y ramène.

  **Les panneaux de la barre latérale** s'ouvrent par **Alt+1…9** puis
  **Alt+0** (les dix premiers boutons visibles — la numérotation suit ce que
  vous masquez dans les réglages, et chaque infobulle dit la sienne), par
  **Alt+Page suiv./préc.** de proche en proche, ou par leur nom dans la
  palette. Le panneau ouvert reçoit le focus ; le même Alt+N rend la main au
  terminal.

  **Toutes les listes** (Hôtes, SFTP, Snippets, Clés, Bases, Runbooks,
  flotte, diagnostic, GuiVault…) se parcourent aux flèches : ↑/↓/Début/Fin,
  **Entrée** pour l'action principale (se connecter, ouvrir), **→/←** pour
  déplier, replier ou remonter au dossier, **Espace** pour cocher,
  **Maj+F10** pour le menu « … », une lettre pour aller à la recherche du
  panneau et ↑/↓ pour en revenir. Les catégories des Paramètres se
  parcourent de la même façon, et **Ctrl+,** les ouvre et les referme.

  La palette de commandes cherche désormais mot à mot : « panneau clés »
  trouve « Panneau — Clés ».

### Changed

- Trois raccourcis ouvraient un panneau que leur bouton de la barre ouvrait
  déjà : **Ctrl+Maj+Q** (Bases de données), **Ctrl+Maj+O** (Opérations de
  flotte) et **Ctrl+Maj+D** (Diagnostic réseau) sont retirés au profit des
  raccourcis de panneaux ci-dessus. Ctrl+Maj+A (Activité) reste : cet
  onglet n'a pas de bouton dans la barre.

## [4.0.0] - 2026-09-18

Version majeure : Guiterm devient un client de coffre partagé. Rien ne change
pour qui l'utilise sans compte — le profil local reste exactement ce qu'il
était.

### Added

- **GuiVault : synchronisation chiffrée et vaults partagés.** Un serveur
  compagnon auto-hébergé ([GuiVault](https://github.com/GulliGulli28/GuiVault),
  une image Docker) synchronise hôtes, dossiers, clés, snippets et
  connexions SQL — mots de passe, passphrases et contenus de clés compris —
  entre appareils, et les partage dans des **vaults** d'équipe. Guiterm reste
  utilisable sans compte, comme avant.

  **Chiffré ici, jamais lisible là-bas.** Tout est chiffré dans Guiterm avant
  de partir (Argon2id, XChaCha20-Poly1305, X25519) ; le serveur ne détient
  aucune clé et ne voit que des blobs. Personne ne peut réinitialiser un mot
  de passe maître oublié — c'est le prix de ce modèle, dit dans le
  formulaire.

  **Partager, c'est envelopper une clé pour quelqu'un.** Un vault partagé a
  des membres et des rôles (lecteur, éditeur, admin, propriétaire), des
  invitations — y compris vers quelqu'un qui n'a pas encore de compte — et
  une **rotation de clé** au retrait d'un membre. Avant tout partage, Guiterm
  exige que l'**empreinte** de la clé publique du destinataire ait été
  vérifiée par un autre canal et épinglée : c'est la seule défense contre un
  serveur qui substituerait sa propre clé, et une empreinte qui change est
  affichée comme une alerte, jamais acceptée en silence.

  **Un workspace par compte, jamais mélangé au local.** Un sélecteur en tête
  du panneau Hôtes affiche soit « Cet appareil (local) », soit le compte
  connecté — vault personnel et vaults partagés — sans fermer la session (la
  synchronisation continue pendant ce temps). Déconnecté, le panneau
  GuiVault propose les comptes déjà utilisés ici pour se reconnecter. Le
  compte affiché, **chaque vault est un dossier de premier niveau** des
  panneaux Hôtes, Clés, Snippets et Bases de données — Personnel, puis
  chaque vault partagé, avec ses dossiers dedans — et son menu « … » crée un
  hôte dedans ou ouvre le vault. Le contenu d'un vault, personnel compris,
  est une **arborescence à cocher** (dossiers, hôtes, connexions ; clés et
  snippets regroupés), comme le menu d'hôtes : cocher, puis **Déplacer
  vers**, **Copier vers** un autre vault ou cet appareil, ou **Supprimer**.
  « Ajouter… » ouvre la même arborescence avec un dossier par origine — cet
  appareil, le vault personnel, chaque autre vault — pour déplacer ou copier
  ici (un vault en lecture seule se copie, ne se déplace pas). Avant d'agir,
  **« Ces entités suivront »** liste ce que la sélection emmène : les
  dossiers, obligatoires ; la clé, l'icône, les bastions, le relais Docker
  ou l'hôte d'un tunnel, proposés cochés et décochables. Les icônes
  personnalisées voyagent aussi, et un hôte dont l'icône manque retombe sur
  celle de son type au lieu d'une case vide. Le menu « … » d'un hôte propose
  **Déplacer vers** un autre vault ; le champ « Vault GuiVault » est sur les
  formulaires d'hôte, de dossier et de connexion, et une entité d'un vault
  en lecture seule a son formulaire grisé, avec la raison.

  **La barre de profil**, en tête de la barre latérale sur tous les
  panneaux, dit quel workspace est affiché — cet appareil ou le compte — et
  l'état de la synchronisation (en cours, dernière synchronisation,
  verrouillé), avec un bouton pour synchroniser maintenant. Une
  synchronisation qui reçoit des changements le dit, par vault. Un vault que
  le compte ne liste plus apparaît en « Vault inaccessible » avec un bouton
  **Rapatrier** dans le personnel. La flotte et le diagnostic réseau
  montrent aussi les hôtes dont le dossier n'est pas ici.

  **Le reste** : second facteur TOTP avec codes de récupération, liste des
  appareils connectés et déconnexion à distance, changement de mot de passe
  maître, journal d'audit par vault, synchronisation automatique (intervalle
  réglable) et **immédiate** dès qu'un autre membre écrit, « rester
  déverrouillé sur cet appareil » désactivable. En cas de modification des
  deux côtés, la version locale est conservée et la notification le dit.

### Fixed
- Le panneau Transfert, la flotte et le diagnostic réseau ne montraient pas
  un hôte dont le dossier n'est pas dans le workspace (reçu d'un vault
  partagé sans son dossier) ; il s'affiche à la racine, comme dans Hôtes.
- Un hôte ou un dossier dont l'icône personnalisée manque affichait une
  case vide au lieu de l'icône de son type.
- Le menu « … » d'un hôte en bas de fenêtre s'ouvrait à moitié hors écran ;
  il se place au-dessus de son bouton.

## [3.5.0] - 2026-09-15

### Added

- **Élever un panneau de transfert en root.** Un panneau SSH se heurtait à
  « Permission denied » sans rien pour s'en sortir : entrer dans un dossier
  fermé, lire un fichier protégé, écrire hors de son dossier personnel. Deux
  gestes, sur le même mécanisme.

  **Sur un refus**, une bannière apparaît là où l'action a échoué et propose
  « Réessayer en root » : l'action est rejouée avec les droits de root — la
  copie, le chmod, la suppression, le renommage, la création, l'archivage — puis
  les droits sont rendus. Le panneau n'est élevé que le temps de l'action. Une
  exception, visible : entrer dans un dossier que seul root peut lire laisse
  le panneau élevé, puisqu'en redescendre en ferait ressortir aussitôt.

  **Pour rester en root**, le bouton bouclier dans l'en-tête du panneau bascule
  tout le panneau : listing, navigation, opérations et transferts dans les deux
  sens. Un liseré ambre entoure le panneau tant qu'il l'est — supprimer dans le
  mauvais des deux ne se rattrape pas. Redescendre est refusé depuis un dossier
  que l'utilisateur ne peut pas lire, en nommant le dossier et en demandant de
  remonter d'abord, plutôt que de téléporter ailleurs sans prévenir.

  Le mot de passe, quand `sudo` en réclame un, est demandé par la même invite
  que l'authentification interactive d'un serveur, puis **retenu en mémoire
  pour cet onglet seulement** : jamais écrit sur le disque, ni dans le coffre,
  ni dans le trousseau, et oublié s'il s'avère faux. Un `sudo` sans mot de
  passe n'en demande aucun.

  Sous le capot, un seul `sudo` est lancé et tenu ouvert par panneau élevé :
  le ticket de `sudo` est attaché au terminal, et chaque commande SSH ouvre un
  canal neuf — un `sudo` par commande aurait redemandé le mot de passe à
  chaque dossier listé. Le contenu des fichiers, lui, continue de passer par
  SFTP à travers un fichier de transit dans le dossier personnel, donc avec la
  progression et l'annulation habituelles ; le transit est effacé dans tous
  les cas, échec compris. Réservé aux panneaux SSH : le panneau local est déjà
  votre session, et un conteneur Docker ou un pod Kubernetes s'ouvre déjà avec
  les droits de son `exec`.

- **Apparence, réglages fins.** Taille du texte et de l'icône des hôtes
  (11–18 px, 12–32 px) et des dossiers (11–20 px, 12–32 px), chacune au
  curseur avec un aperçu réel juste dessous ; couleur d'accent libre via le
  sélecteur de couleur du système, en plus des huit couleurs nommées ;
  police de l'interface (Système, Inter, Segoe UI, Helvetica/Arial, Verdana,
  JetBrains Mono) séparée de celle du terminal ; police propre aux panneaux
  de transfert ; trois thèmes de terminal clairs (Clair, Solarized Light,
  GitHub Light).

- **L'arborescence d'hôtes se souvient.** Les dossiers repliés et la
  position de défilement sont retenus d'un lancement à l'autre — les
  dossiers repliés en commun entre les panneaux Hôtes et SFTP, le
  défilement propre à chacun.

### Changed

- **Refonte visuelle de l'interface.** Surfaces plates séparées par une
  bordure d'un pixel, rayons resserrés (6 px pour ce qu'on manipule, 8 pour
  les cartes, 12 pour les modales), accent réservé à ce qui agit (bouton
  primaire, élément actif, focus), données en chasse fixe et coquille en
  sans. Le halo « aurora » en fond, les boutons en verre dégradé, l'anneau
  lumineux sur l'hôte actif, les emojis en guise d'icônes et les textes de
  10 px disparaissent. Les cases à cocher sont dessinées par l'application
  (elles suivent le thème) et les onglets se partagent la largeur comme dans
  un navigateur au lieu de faire apparaître une barre de défilement. Fond
  par défaut : Zinc, accent par défaut : Bleu — un fond et un accent déjà
  choisis restent tels quels.

- **Une seule ligne pour toutes les listes.** Hôtes, SFTP, cibles de flotte
  et de diagnostic, clés, bases, tunnels, snippets, runbooks et clés d'hôtes
  ont la même anatomie : icône, nom avec badges et méta, ligne secondaire
  (adresse en mono, système collecté, tags), actions révélées au survol. En
  fenêtre étroite, rien ne disparaît : ce qui ne tient pas passe à la ligne
  et la ligne grandit — le nom garde la priorité. La liste des hôtes montre
  ainsi trois fois plus de machines qu'avant, adresse et système compris.

- **Mode clair remis d'aplomb.** Plus aucune couleur codée en dur : les
  fonds clairs ont leur teinte et leur nom propres (Ardoise, Gris, Sable,
  Blanc pur, Ciel, Lavande) et le texte accentué contraste correctement
  sur du blanc.

- **Paramètres plus larges.** Le panneau s'élargit à leur ouverture, les
  catégories ont leur nom, les fonds sont des échantillons à trois tons.

### Fixed

- **Un fichier copié vers un hôte arrivait vide.** Toute copie SFTP vers un
  hôte distant — depuis cette machine comme depuis un autre hôte — laissait un
  fichier de 0 octet à l'arrivée, sans un mot. Le report de la date de
  modification, fait juste après chaque copie, envoyait par erreur une taille
  de zéro en même temps que la date : le serveur tronquait le fichier, puis
  refusait le reste de la demande, et cette erreur-là était volontairement
  ignorée. Le même défaut vidait un fichier dont on changeait seulement les
  permissions. Régression du 2026-08-23 (comparaison d'arborescences), plus
  visible sur une copie d'hôte à hôte parce qu'elle relit aussitôt ce qu'elle
  vient d'écrire. Au passage, une montée qui échoue en cours de route (disque
  plein, quota) est maintenant rapportée au lieu de passer pour réussie.
- **Un onglet de transfert restauré rouvre là où il était.** Reprendre la
  session remettait bien l'hôte à droite, mais toujours « local » à gauche,
  dans le dossier personnel — quel que soit l'hôte qu'on avait mis à gauche
  et l'endroit où l'on travaillait. Les deux panneaux sont maintenant retenus
  avec l'onglet, source et dossier compris ; un panneau posé sur un hôte
  supprimé depuis retombe sur son défaut plutôt que d'ouvrir en erreur.

## [3.4.0] - 2026-09-10

### Added

- **Envoyer une chose d'un onglet à l'autre.** L'app savait faire beaucoup de
  choses côte à côte, et presque rien entre elles : un chemin trouvé dans un
  onglet se recopiait à la main dans un autre, une liste de machines cochée
  quelque part se recochait ailleurs. Quatre gestes remplacent ça, tous sur le
  même mécanisme.

  **Un résultat de recherche de fichiers** savait s'ouvrir dans votre éditeur,
  et rien d'autre. Le bouton ⋮ à côté d'un résultat ouvre maintenant un
  terminal dans le dossier du fichier trouvé, ou un panneau de transfert posé
  dessus.

  **Le clic droit dans un panneau de transfert** propose les mêmes
  destinations — et cette fois **sur un fichier**, pas seulement sur un
  dossier : « ouvrir un terminal dans son dossier » est le geste qui manquait
  le plus. Le bouton « Terminal ici » de la barre d'outils, lui, ne change pas.

  **Une adresse surlignée dans un terminal** (`10.0.3.12:5432`,
  `db.interne.lan`, `deploy@bastion.lan`) part vers le diagnostic réseau avec
  `Ctrl+Shift+Alt+K` : l'onglet s'ouvre sur cette adresse, sur ce port, et
  sonde **depuis la machine où vous avez lu l'adresse** — une IP privée
  aperçue dans un `ss` sur un bastion ne veut rien dire depuis votre poste. Le
  raccourci traverse le terminal, contrairement à celui de la palette qui ne
  peut pas le faire sans prendre `Ctrl+K` à tous vos shells.

  **Les cibles cochées pour une opération de flotte** s'envoient au diagnostic
  réseau, et inversement : « ma commande a échoué sur ces douze-là » puis
  « est-ce qu'elles répondent seulement ? » ne demande plus de les recocher de
  mémoire. Le diagnostic écarte ce qu'il ne sait pas viser — un conteneur
  Docker, un pod ou la machine locale n'a pas d'adresse enregistrée — et
  annonce dans son libellé le nombre exact d'hôtes qu'il reprendra, plutôt que
  d'en perdre en chemin.

  Ce qui n'y est pas, dit plutôt que suggéré. **Une adresse ne va pour
  l'instant qu'au diagnostic réseau** : ouvrir un tunnel, créer un hôte ou une
  connexion de base de données depuis une adresse lue viendra ensuite. **Un
  terminal ne sait pas dans quel dossier il se trouve**, donc il ne propose pas
  d'y ouvrir un transfert. Et **une colonne d'adresses dans un résultat SQL**
  n'est pas encore une source de machines.

- **Les réglages signalent une combinaison de touches qui en écrase une
  autre.** Deux actions sur le même raccourci, et la seconde ne se déclenchait
  jamais — sans le moindre signe, puisque seule la première est retenue. Le
  seul avertissement existant portait sur les combinaisons que le **shell**
  utilise déjà, pas sur celles de l'app entre elles. Réglages → Raccourcis
  marque désormais l'action perdante d'un ⛔ nommant celle qui passe avant.

- **Une étape de runbook peut jouer un playbook Ansible.** Une procédure
  enchaînait des commandes shell et des programmes du langage adaptatif ; il lui
  manquait ce que beaucoup de gens font entre les deux. C'est la troisième forme
  d'étape, à côté de « Commande » et « Langage ».

  **Le playbook est joué depuis un hôte relais, pas depuis votre poste.** Vous
  choisissez la machine dans votre liste d'hôtes — un nœud de contrôle, celui
  qui a déjà Ansible, vos rôles et votre inventaire — puis vous **parcourez son
  système de fichiers** pour désigner le playbook, et l'inventaire si vous n'en
  voulez pas celui de son `ansible.cfg`. Rien ne se tape : un chemin saisi à la
  main ne se vérifie qu'au lancement, c'est-à-dire au pire moment ; le parcourir
  prouve qu'il existe pendant que vous le choisissez. Conséquence agréable :
  Ansible n'a pas besoin d'être installé sur votre machine, ce qui compte sous
  Windows où il ne tourne pas nativement.

  **L'étape ne vise que les machines que vous avez cochées**, et seulement
  celles qui viennent d'un inventaire importé — ce sont les seules dont Guiterm
  connaît le nom Ansible. Les autres sont listées comme non visées, avec la
  raison, plutôt qu'ignorées en silence : un playbook qui toucherait moins de
  machines que prévu sans le dire est pire qu'une étape qui refuse. Et la
  commande porte toujours une restriction de portée, jamais l'inventaire entier
  du relais.

  **Le rapport reste par machine.** Le récapitulatif d'Ansible est relu pour
  produire un résultat par cible, pas un seul pour le relais : « continuer sans
  les machines en échec » garde donc tout son sens. Une machine visée mais
  absente du récapitulatif compte comme un échec, jamais comme une réussite
  silencieuse.

  **La sortie s'affiche pendant que le playbook tourne**, tâche par tâche, au
  lieu d'arriver d'un bloc à la fin — un playbook dure des minutes.

  Deux limites dites plutôt que suggérées. Guiterm ne lit pas le playbook, qui
  vit sur le relais : il ne peut donc rien dire de ce qu'il détruit, et une
  étape playbook ne déclenche pas la pause d'approbation automatique — passez-la
  sur « toujours demander » quand elle le mérite. Et une procédure contenant une
  étape playbook désigne une machine précise, donc elle n'est plus transposable
  telle quelle chez quelqu'un d'autre, contrairement aux autres étapes dont la
  portée ne nomme jamais d'hôte.

## [3.3.0] - 2026-09-07

### Added

- **Runbooks exécutables — des procédures ordonnées sur une flotte.** Une
  opération de flotte répond à « lance ça partout ». Un incident se déroule
  rarement comme ça : il y a un ordre, et une étape qui échoue ne doit pas
  laisser la suivante partir sur des machines à moitié préparées. Un runbook
  est une suite d'étapes, chacune avec son titre, ses notes, sa commande (shell
  libre ou langage adaptatif), les machines qu'elle vise, et ce qui se passe
  quand l'une d'elles échoue : arrêter la procédure, continuer avec tout le
  monde, ou continuer sans les machines tombées. Nouveau bouton « Runbooks »
  dans la barre latérale.

  Les cibles sont celles cochées pour les opérations de flotte — la même
  arborescence, pas une deuxième. Une étape peut restreindre cette sélection
  par tag et par dossier ; jamais par machine nommée, pour qu'une procédure
  garde son sens ailleurs que sur votre poste.

  **Une pause avant ce qui ne se défait pas.** Chaque étape choisit quand
  s'arrêter pour demander : avant une opération sans retour (le réglage par
  défaut), jamais, ou toujours. La boîte nomme les opérations concernées et dit
  pourquoi elles sont définitives — un compte supprimé emporte son dossier
  personnel, un dossier retiré ne se recrée pas plein. Tout ce qui n'est pas un
  « oui » explicite est un non : refuser, fermer la boîte, arrêter la procédure
  ou ne pas répondre pendant dix minutes mènent au même endroit, l'étape n'a
  rien lancé et la procédure s'arrête là. Une commande shell libre, elle, n'est
  jamais présumée destructrice, et l'interface le dit plutôt que de le laisser
  croire : reconnaître un `rm -rf` caché dans un `sh -c` demanderait
  d'interpréter du shell arbitraire, et deviner donnerait une assurance fausse.
  Pour ces étapes-là, « toujours demander » existe.

  **Un runbook est un fichier.** Une procédure s'exporte en `.runbook.json` et
  se réimporte — dans un dépôt Git, dans une revue, chez un collègue. Le
  fichier ne contient aucun identifiant de machine, donc il vaut encore
  ailleurs ; et réimporter le même fichier met la procédure à jour au lieu d'en
  empiler une copie, ce qui rend « `git pull` puis importer » sans danger. Un
  fichier qui n'en est pas un est refusé en le disant, et les programmes en
  langage adaptatif y sont validés à la lecture — mieux vaut un import refusé
  qu'une procédure qui s'arrête au milieu d'un incident.

  Chaque exécution laisse un rapport : ce que chaque étape a lancé, sur quelles
  machines, avec quels résultats, les machines non visées et pourquoi, et
  l'endroit exact où la procédure s'est arrêtée. Il s'exporte en markdown, à
  coller dans un ticket. Les sorties des machines qui ont réussi n'y sont pas —
  seulement celles qui ont échoué : un rapport qui recopie le journal de
  cinquante machines ne se lit pas.

  Deux limites dites plutôt que suggérées : arrêter une exécution prend effet
  entre deux étapes et non au milieu de l'une, parce que couper une commande à
  mi-chemin laisserait des machines dans un état que la procédure ne décrit
  nulle part ; et les notes d'une étape sont conservées telles quelles, sans
  mise en forme markdown.

## [3.2.1] - 2026-08-27

### Added

- **Retry a failed connection without closing the tab.** A session that failed
  to open used to leave a dead tab: the only way to try again was to close it
  and reopen the target from the sidebar, losing its place. The cause is
  usually transient — a server restarting, a VPN coming back up, a one-time
  code entered too late — so every session screen now offers "Réessayer": SSH
  (including Docker and Kubernetes exec), local terminal, the RDP preview, SQL,
  Redis, MongoDB and each transfer panel. The RDP preview also offers
  "Reconnecter" once a session has ended.
- **Target selection for fleet operations and network diagnostics moved to the
  sidebar.** Both tabs carried their own host tree, narrower than the one the
  sidebar already shows under "Hôtes" and "SFTP" — so which machines you were
  picking, and where you picked them, depended on what you meant to do with
  them. Both are now sidebar panels of their own, with the same cards, the same
  collapsible folders and the same search field as the other two; the tab keeps
  the command (or the question) and the results. Clicking the button opens the
  panel and the tab together, switching between the two tabs brings each one's
  targets with it, and the tab carries a "14 cibles · modifier" summary that
  takes you back to the panel when the sidebar is showing something else.
- **The network diagnostics panel can pick hosts by their collected state.**
  The same five criteria the fleet already offered — OS, RAM, CPU count, load
  average, uptime — plus the button that collects that state, because "which of
  my hosts are Debian, or under load?" is as good a question before a
  reachability check as before a command. SSH hosts only: the local terminal
  and Docker/Kubernetes containers carry no collected state.
- **The update check now says what the server advertises.** "À jour ✓" used to
  cover two very different situations: you really do have the latest version,
  or GitHub is still advertising the previous one because a freshly published
  release has not become "latest" yet — in which case the answer is simply to
  wait a few minutes. The check now names which of the two it is. Both the
  manual check and the six-hourly background one also ask intermediaries not to
  serve a cached answer.

### Fixed

- **The RDP clipboard now follows copies made after the session opened.**
  Pasting into the remote desktop only ever produced whatever was on the
  clipboard when the session started; everything copied afterwards stayed
  invisible to the server. The clipboard bridge ignores updates while it
  believes its own window is active — its guard against echoing back a
  clipboard it just filled from the remote side — and that window, hidden
  inside a separate process that never holds the foreground, was never told
  otherwise. It is now, and the guard that matters (not echoing remote content
  back) is untouched.
- **A crash no longer disappears without a trace.** The Windows build has no
  console, and a panic on the main thread ends the process without producing a
  Windows error report, so an application that "stopped on its own" left
  strictly nothing behind — not in its own log, not in the event log. Panics
  are now written to `panics.log` next to the daily logs (Paramètres → Général
  points at the folder), with the thread, the location and a backtrace. This
  does not prevent a crash; it makes the next one answerable.

## [3.2.0] - 2026-08-25

### Added

**Persistent terminal sessions.** Until now a dropped connection gave you back
*a* shell, not *your* shell — the working directory, the running command and
whatever was on screen went with it. Set "Session persistante" to `tmux` on a
host (off by default, per host) and its terminals run inside a named
server-side session that outlives the connection carrying it.

- A dropped VPN, a laptop going to sleep, closing the tab, restarting the app
  or rebooting your machine all reattach to the same screen, working directory
  and running command included.
- The terminal now says which one you got: "session reprise" when your work is
  back, and a one-line notice when the host has no `tmux` and the session
  therefore won't survive. Nothing fails in that case — the connection opens
  as it always did.
- A session manager, in an SSH host's menu under "Sessions": what is still
  running on that host, since when, how many windows, and whether anyone is
  attached to it. Click one to reopen it in a tab; "Terminer" closes it for
  good, after a confirmation that says what that costs. Closing a tab detaches
  rather than ends the session — that is the point, closing the app must not
  kill your work — so this is how you get back to a session whose tab is gone,
  and how you stop the ones you are done with.
- The manager only ever offers sessions this app opened (`guiterm-…`): your own
  `tmux` sessions on the same host are never listed, and never closable from
  here.
- Losing the connection to a persistent terminal no longer closes its tab. The
  tab goes back to being a thumbnail that says the session is still open on the
  host, and one click picks it back up. This is the common case, not an edge
  one: automatic reconnection is off by default, so a VPN dropping went
  straight to closing the tab — taking with it the only thing that could find
  the session again.
- Tabs backed by a persistent session carry a pin in the tab bar, and closing
  one no longer asks for confirmation: there is nothing left to warn about,
  since closing detaches instead of killing.
- New setting, off by default (Général → Session): "Reprendre seules les
  sessions persistantes". Restored tabs that have a session reopen on their own
  at launch; every other tab still waits for a click. Leave it off if your
  hosts ask for a one-time code — the app would connect to several of them the
  moment it starts.
- "Observer" in the session manager opens a session read-only: your keystrokes
  are not sent, and — this is the part that matters — the view takes the
  session's own size instead of your window's. Joining at a different size
  resizes the session for everyone working in it, which `tmux attach -r` does
  *not* prevent. A session bigger than your window has its font shrunk to fit,
  down to a readable floor — so the terminal zoom does nothing on a tab you are
  only watching.
- "Partager" copies the exact command a colleague can paste to watch the same
  session from their own terminal. Guiterm invites nobody: joining a session
  needs an SSH account on that host, and there is no relay. Neither "Observer"
  nor "Partager" is a security boundary — anyone with a shell on the host can
  attach with write access — and the manager says so on screen.
- tmux's own status bar is hidden in persistent sessions, so they look like an
  ordinary terminal rather than sprouting a green bar. Turn it back on in
  Général → Session if you use tmux windows (Ctrl+B then c) and want to see
  them. The setting applies on every reconnection, so it also reaches sessions
  that are already open — and turning it off simply hands the option back to
  your own `.tmux.conf` instead of forcing the bar on.
- The shortcut editor now warns that Ctrl+B is tmux's prefix, not just a
  readline binding. Nothing is broken today — the sidebar shortcut does not
  intercept it inside a terminal — but binding an app action that does would
  make every persistent session unusable.
- The mouse wheel now scrolls back through history in a persistent session. It
  did nothing before, and not by oversight: tmux repaints the whole screen, so
  the terminal's own scrollback stays empty and the history lives inside tmux.
  Handing tmux the mouse is what opens it. The trade-off, in the setting
  itself (Général → Session): while an application holds the mouse, selecting
  text needs Shift held down. Turning it off hands the option back to your own
  `.tmux.conf` rather than forcing it off.

### Changed
- Every field where you pick a host now shows your folders, not a flat list.
  The transfer panel's source selector, the split terminal, the tunnel form,
  the key deployment field, the database tunnel and SQL export destinations,
  the Docker relay and bastion fields of the host form, the activity filter,
  and the "choose a saved host" dialogs all open the same tree the sidebar
  shows — nested folders, each host's icon, its `user@address`, and its tags
  as chips. A search box at the top filters on name, address, user **or tag**,
  and Enter picks the first match. Two machines with the same label in two
  different folders were previously indistinguishable in these fields.
- The fleet and network-diagnostics target lists are grouped the same way:
  folders, then hosts, with Docker containers and Kubernetes pods nested under
  the host they run on. Each folder has its own checkbox that ticks everything
  below it, and the filter now matches tags too.
- The command palette lists hosts by their folder path ("Se connecter — Prod ›
  Web › api") and finds them by tag or address as well as by name.

### Fixed
- Session rows in the persistent-session manager were cut off mid-sentence
  ("Session ouverte il y a…"). The dialog was sized for a container list, where
  a row is just a name; these rows carry two lines of text and three actions,
  and the actions take up their width even when they are only visible on hover.
- Closing a terminal tab left the remote end attached. The SSH channel was only
  sent an end-of-input, never closed, and a remote program that ignores that —
  `tmux attach` is one — kept running until the whole SSH connection went away.
  With persistent sessions this was visible as a session stuck on "open
  elsewhere", still constraining the window size for whoever was really working
  in it. Applies to SSH, Docker exec and Kubernetes exec alike.

## [3.1.1] - 2026-08-24

### Added
- Files and folders can be dragged from one transfer panel to the other with
  the mouse. Dropping in the empty part of the far panel copies into the
  folder it is showing; dropping onto one of its folders copies inside that
  folder, without having to open it first. A drag started on a selected line
  carries the whole selection. Letting go inside your own panel, anywhere but
  on a folder, does nothing — that is the "actually, no" gesture.
- Folder sizes, on demand. The "—" in a folder's Taille column is now a
  button that computes what the folder actually holds, and "Σ Tailles"
  computes every folder in the current listing. It is deliberately not
  automatic: this is a full recursive measurement per folder, which on a large
  tree takes real time. The work happens where the files are — a single
  command on the host rather than one network round trip per file — so
  measuring a remote folder costs about what typing `du` there would.
- A selection can be archived, as .tar.gz or .zip, from the "Archiver" button.
  The archive is created on the spot, on the machine holding the files, so
  archiving a remote folder transfers nothing across the network. An existing
  archive of the same name is never overwritten — with .zip that matters more
  than it sounds, since zip would have added to the old archive rather than
  replaced it, quietly mixing two backups. Note that .zip on a remote host
  needs the `zip` command, which minimal servers and most containers don't
  ship; the error says so when it is missing.
- Searching in a transfer panel. The field that used to say "Aller à" now
  filters the current folder as you type, and pressing Enter searches
  recursively below it — on the host itself, not by listing folders one by
  one. Opening a result takes you to the folder holding it, with the result
  already ticked. Every search is bounded in depth, in results and in time,
  and says when what came back is only part of the answer.
- Copying between panels shows what it is doing. It used to be a silence: the
  panel froze until the last byte, with no progress, no name, and a Cancel
  button that only ever worked for files dropped from the Explorer. A copy now
  runs in the background with one bar for the whole batch — measured up front,
  one `du` per selected folder rather than a network round trip per file — the
  name of what is going through, and a Cancel that stops it.
- Archives can be extracted where they are, from the "Extraire" button that
  appears when you select a .tar.gz, .tgz or .zip. It offers the archive's own
  name as the folder to extract into, since dumping five hundred files into
  the current folder is rarely what you meant; clearing that field extracts in
  place. Like archiving, nothing crosses the network to do it. Extracting a
  .zip on a remote host needs `unzip`, and says so when it is missing.
- Dotfiles can be hidden, with the "Cachés" button in the panel toolbar. It
  stays as you left it. The default is still to show them: this is an SSH
  client, and going after a `.env` or an `.ssh/` is half of why you open the
  panel.
- Files can be selected the way they can in any file manager: click to select
  one, Ctrl-click to add or remove, Shift-click to extend. The keyboard works
  too — arrows and Home/End to move, Space to tick, Ctrl+A for everything,
  Enter to open, Backspace to go up, Delete to remove, Escape to clear, F5 to
  refresh (there is also a ⟳ button next to the path now).
- Right-clicking a line opens a menu with what applies to it — open or edit,
  copy across, rename, permissions, archive, extract, delete — instead of
  making you find the button in the toolbar.
- The free space of the filesystem you are looking at is shown beside the
  path, on both panels, and turns amber below 10%. It is the question you ask
  right before sending ten gigabytes somewhere, and it used to mean opening a
  terminal to answer it.
- "Terminal ici" opens a terminal tab on the same machine as the panel —
  local, SSH host, Docker container, Kubernetes pod — already in the folder
  you were looking at. Right-clicking a folder offers the same for that
  folder. The panel and the terminal look at the same machine; getting from
  one to the other used to mean reconnecting by hand and retyping the path.
- The two panels can be compared. "Comparer les dossiers" inventories both
  sides and lists what differs: present on one side only, newer on one side,
  same date but a different size. You tick what you want, pick a direction,
  and it copies — through the same machinery as any other copy, with progress
  and cancellation, creating missing folders along the way. Nothing is ever
  deleted, and nothing moves without a click.

  Each inventory is one command per side rather than a network round trip per
  folder. The comparison is on name, size and date — never on content, which
  would cost as much as copying everything. Clocks are given two seconds of
  slack, so a tree you just synchronised doesn't report itself as different
  all over again. Depth and file count are bounded, and the panel says when
  what it shows is only part of the answer.
- Two files can be compared line by line, whatever their names, wherever they
  are — including two files sitting in the same folder. Pick one ("Comparer ce
  fichier…" in the toolbar, or the right-click menu), then pick the second;
  or tick two files at once and compare them straight away.

  The view names both files, since they need not share a name; highlights the
  part of a line that actually changed rather than just the line; reads
  unified or side by side (remembered between times); walks from one change to
  the next with ▲▼ or n/p; and swaps the two sides with ↔, because they tend
  to get picked in the wrong order. Long stretches of identical lines are
  skipped, the way `diff -u` does.
- The diagnostics log now records when the app starts and when it exits
  cleanly. Before, it simply stopped at the last thing that happened, which
  could not tell an app that was closed from one that was killed or crashed —
  "why did it close?" had no answer in the file. A start with no preceding
  exit is now the signature of a close nobody asked for.

### Changed
- The path shown above a transfer panel is now clickable, one level at a time,
  which is what the "Aller à" field mostly got used for. Going up three
  folders is a click rather than a retyped absolute path.
- A folder in a transfer panel still opens on a single click, and can now also
  be *selected* without opening it — Ctrl-click, Shift-click, or its checkbox.
  That is what makes it possible to archive, copy or delete a folder from the
  same selection as everything else.

### Fixed
- Transfer panel columns line up. The header and the rows each carried their
  own set of widths, and rows carried a varying number of action buttons where
  the header reserved room for one, so a line without an edit button shifted
  all of its columns relative to the line above it. On top of that the date
  column had a fixed width while the panel's font size goes up to 20px, which
  is why "Modifié" spilled over "Type" at larger sizes. Columns now come from
  one shared grid, sized from your font size, and Modifié/Type step aside when
  the panel is genuinely too narrow for them.
- "Dossier parent" goes to the parent folder instead of jumping to the root of
  the disk. It looked for the last "/" in the path, and a local panel on
  Windows opens on something like `C:\Users\vous`, which contains none.
- Copying a file onto one of the same name at the destination no longer
  replaces it without a word. The panel now says which entries are already
  there and offers to replace, keep both (`rapport (2).pdf`, extension
  preserved), skip them, or call the whole thing off. This was the one thing
  in the panel that could lose data, and it applied to files dropped from the
  Explorer too. Note that the question is asked about the entries you picked;
  deeper inside a folder being copied over another, files of the same name are
  still replaced — which is what merging a folder means.
- Copying a folder onto a folder of the same name works instead of failing.
  Locally it merged; over SFTP it stopped at "cannot create directory", since
  the folder was already there.
- Closing a transfer tab while a copy is running no longer pulls the SSH
  connection out from under it.
- The transfer panel's toolbar no longer grows a second line when you select
  something, which pushed the whole listing down — under the cursor, right
  before the next click.
- Copying a file now carries its modification date over, instead of stamping
  the copy with the time of the transfer. Beyond being wrong, this made
  comparing two trees useless right after synchronising them: everything just
  sent looked "newer on the far side".
- Buttons in the transfer panel's toolbar use drawn icons instead of
  characters the system font may or may not have — "Terminal ici" in
  particular showed as an empty box.

## [3.1.0] - 2026-08-20

### Added
- Queries you run against a database are remembered. The "Historique" button
  beside "Exécuter" lists them, most recent first, each with when it ran and
  which connection it ran on; clicking one puts it back in the editor. The
  list is shared across connections, because a query written for one database
  is usually worth running against another. Only queries that actually
  succeeded are kept — a typo is not something you want offered back — and a
  table's preview doesn't count, since you clicked it rather than wrote it.
- Adaptive snippets can be written in plain French instead of the small
  targeting language. The "Décrire en français…" field, which until now lived
  only in the Fleet tab, is now in the snippet editor too — so building a
  reusable action across a mixed fleet no longer means knowing the grammar by
  heart. What the assistant writes is still that language and never shell, and
  it goes through the same parser as anything typed by hand before you see it.
- Hosts and the things that go through them are no longer separate lists. A
  host's menu now shows what depends on it — databases reached through its
  tunnel, Docker and Kubernetes hosts it relays for, port forwards saved on
  it — and the first two open in one click. The other way round, the host
  named under a database connection ("via bastion-prod") is now a link that
  opens a terminal there, which is where you tend to want to be when a
  database won't answer.

  Nothing new is stored for this: your connections already recorded which
  host they travel through. Only nothing ever read it in that direction.
- The remote mouse cursor now shows in the embedded RDP preview, and changes
  shape as the remote side does — a text bar over a field, a resize arrow on a
  window edge, nothing at all where the application hides it. It is drawn by
  your own machine at your pointer's real position rather than painted into
  the remote picture, so it stays exactly under your hand instead of trailing
  the connection. One case it cannot follow: an application that moves the
  pointer itself, which a window on your desktop is not allowed to do.
- The window reopens where you left it, at the size you left it, maximised
  included — instead of returning to the same middling rectangle every time.

### Changed
- The app is quicker to become usable: the terminal engine, which is the
  single largest piece of it, is no longer loaded before the window appears.
  It loads when you actually open a terminal.
- The Docker and Kubernetes counters shown beside a host stop asking while the
  window is hidden, and space out their questions to a machine that isn't
  answering — a host that is switched off is retried every few minutes rather
  than every thirty seconds. Each of those checks opens a real connection, so
  this is traffic and load spared on the far end, not just on yours.
- Windows now shows a publisher for the app in its list of installed
  applications, where the field used to be empty.

### Fixed
- RDP servers that your own Windows client reaches without complaint no longer
  fail here with "Une connexion existante a dû être fermée par l'hôte distant".
  The preview now uses the operating system's own TLS stack — the same one
  Remote Desktop uses — rather than a stricter library that refuses a family of
  encryption suites some Windows servers still negotiate. Those servers close
  the connection outright instead of explaining themselves, which is why the
  error said so little.
- Error messages coming from the connection layer are now in French like the
  rest of the app. Some appeared in English, and one of them quoted an
  internal function name at you.
- Keyboard focus is visible again in the twenty-six places that removed the
  outline without putting anything in its place.
- Tab no longer walks out of an open dialog onto the controls hidden behind
  it. Dialogs also announce themselves as dialogs to assistive software, and
  closing one puts the focus back on the button that opened it.

## [3.0.0] - 2026-08-17

### Added
- Servers that ask for a second factor (one-time code, MFA prompt) can now be
  reached. The app answers the server's questions during the handshake, in a
  dialog that shows the server's own wording — a saved password still answers
  the first hidden prompt on its own, so only the extra factor is asked for.
- Each terminal's font size can be adjusted on its own with `Ctrl` `+` /
  `Ctrl` `-` / `Ctrl` `0`, or `Ctrl` and the mouse wheel. It affects only the
  terminal you're in — not the other tabs, and not the size saved in Settings.
- A fullscreen mode (`F11`, or the button next to broadcast and split). The
  title bar goes away with the window decorations, leaving the tabs and the
  terminal; push the pointer against the top edge of the screen to bring it
  back.
- Machines with no public address and no inbound SSH can now be reached, by
  giving a host a proxy command — the program is run locally and the session
  travels over its input and output, exactly as OpenSSH's `ProxyCommand` does.
  One generic setting rather than a per-provider integration, so AWS Session
  Manager, GCP IAP, `cloudflared` and a site's own jump tooling all work the
  same way. `ProxyCommand` entries are also picked up when importing
  `~/.ssh/config`.
- A "Test the command" button next to that field. It runs the command and says
  what happened: it reports success only when a real SSH server answers, and
  on failure shows the program's own error alongside what to do about it —
  a missing Session Manager plugin, a program that isn't on the PATH, an
  expired SSO session, an instance SSM can't see.
- EC2 instances can be imported as hosts, from Hosts → Add → Import from AWS.
  Pick a profile and a region, search the account by name, id, address, platform
  or tag, tick what you want: the instance id, the proxy command, the login
  guessed from the AMI and the EC2 tags are all filled in, with SSH credentials
  set for the whole batch. Instances SSM cannot reach are listed with the reason
  rather than hidden.
- RDS, Aurora, ElastiCache and DocumentDB databases can be imported as
  connections, from Databases → Import from AWS, each pointed at a saved host to
  reach it through — managed databases usually sit in a private subnet. Aurora
  clusters are offered by their cluster endpoint, the one that survives a
  failover, and their member instances are left out. Engines the app doesn't
  speak (Oracle, SQL Server) are listed with that reason instead of being
  hidden.
- An SSO session can be set up from the app, without a terminal: fill in the
  portal address, authenticate in the browser, then tick the accounts and roles
  you want profiles for. When a session later expires, the error offers to
  reconnect it in one click. Everything is written to `~/.aws/config` in the
  form the CLI writes itself, so your terminal and your other tools see the same
  configuration — and nothing is duplicated into a store of our own.
- Profile pickers show which account each profile reaches, by name rather than
  by twelve-digit number, and regions are picked from the full list (with a
  free-text escape for one newer than this release).

  Nothing about any of this asks for AWS credentials or stores any: every call
  goes through the `aws` CLI you already have configured, so SSO, assume-role
  and MFA keep working exactly as they do in your terminal.
- AWS identities have a sidebar tab of their own. It lists the SSO sessions in
  `~/.aws/config` with whether each one is signed in and for how much longer,
  and the profiles grouped under the session that authenticates them — with the
  account, the role and the region each one reaches. From there you can sign in,
  reconnect, add profiles to a session that is already signed in (no second trip
  through the browser), check who a profile really resolves to at this moment,
  and delete a profile or a session. Until now all of this was reachable only
  from inside the EC2 import panel, and nothing anywhere answered "am I still
  signed in, and as whom".
  A session whose hourly access token has lapsed reads as signed in with a token
  to renew, not as expired: the CLI renews it by itself, without a browser, for
  as long as the AWS session lives — and the app now triggers that renewal
  rather than refusing the operation.
- Connections through AWS Session Manager find the plugin even when it was
  installed while the app was running. A process keeps the PATH it started with,
  so `aws ssm start-session` could report the plugin as missing on a machine
  where it was installed *and* correctly on the system PATH; the standard
  install directories are now searched as well. And when a proxy command fails,
  its error comes with what to do about it — advice that until now appeared only
  under the settings form's "Test the command" button.
- « Est-ce que cet hôte atteint telle adresse, sur tel port ? » — from an SSH
  host's menu, or from the command palette to ask about this machine. The
  answer makes the distinction that matters: a **refusal** means something
  answered and the machine was reached (closed port, stopped service), a
  **silence** means nothing came back at all (firewall, security group, missing
  route). Same symptom, opposite investigations. A name that doesn't resolve
  and a network with no route are told apart too. Several sources can be asked
  at once, which is what turns "it fails from here" into "it fails from
  everywhere" — and nothing is installed on any of them.
- Files can be found on a host without opening a terminal, from an SSH host's
  menu: by name, or by what's inside them. Each hit shows the path, the line
  and the matching text — and opens straight in your editor, as any remote edit
  does, so saving pushes it back. Every search is bounded in depth, in results
  and in time, and says so when what it gives back is partial: a truncated list
  presented as a complete one would make "it isn't there" a wrong answer.
- Environment variables set on a host can be marked secret, one at a time. The
  value then lives in the vault — OS keychain, or the encrypted vault when you
  use one — instead of `workspace.json`, which is where an API token would
  otherwise sit in clear next to your hosts. The form never shows a stored
  secret back, so leaving the field empty keeps it; and when a secret can't be
  read as the session opens (locked vault), the session says which variable and
  why, instead of quietly starting without it.
- An SSO session about to lapse says so, instead of waiting to be looked at.
  A dot appears on the AWS identities tab, and a line in the panel names the
  hosts that are about to lose their access — the typical failure is finding
  the session dead in the middle of a transfer. Only sessions something depends
  on raise it: one no host reaches through costs nothing today, and being
  interrupted for it is what teaches you to ignore the dot on the day it
  matters. A session whose hourly token merely needs renewing is never flagged
  — the CLI renews that one by itself.
- Fleet operations can target an AWS account. Targeting by EC2 tag already
  worked; what no tag can express is "every host of account X", which is the
  real cut when you manage several. The adaptive language gains
  `target profile: prod-admin` (`account` works too), and the target picker a
  row of account chips that select everything reached through one — click two
  to combine them. The match is exact, so `prod` doesn't sweep in both
  `prod-admin` and `prod-readonly`, and a host reached without an AWS profile
  never matches.
- Servers that trust a certificate authority instead of listing keys can now be
  reached. A host using a private key takes an optional certificate alongside
  it — filled in for you when the usual `<key>-cert.pub` sits next to the key.
  It's held as a path and re-read at every connection, because certificates
  from a CA are short-lived by design: whatever renews the file is enough, with
  nothing to redo here. When one won't work, the app says which of the possible
  reasons it is instead of relaying the server's single `Permission denied` —
  expired (and for how long), not valid yet (a clock that disagrees with the
  one that signed it, which is a different fix), missing, or a public key given
  where a certificate was meant.
- A fleet run written in the adaptive language can be undone, from the history:
  "Annuler" shows what the rollback would do before it does anything — the undo
  program in the same language you wrote, the commands each host would actually
  run, and, first and in red, everything it will **not** put back. Undoing
  happens in reverse order, keeping the original's conditions and `sudo`, so it
  reaches exactly the hosts the run reached and no others. Some operations have
  no inverse and say so rather than being quietly skipped: updating packages,
  restarting a service, removing a directory or a user. The rollback is itself
  recorded as a run, so it can be undone in turn.

  Runs made with a free command, and runs from before this release, aren't
  undoable — nothing recorded which operations they performed, and guessing
  that back from the shell they ran is exactly what would undo the wrong thing.
  Their button says so instead of disappearing.
- Fleet operations can tell you which hosts have drifted from a state you
  describe, without changing anything. Write the same adaptive program you
  would run — `install-package nginx` now also reads as "nginx should be
  installed" — and press "Vérifier l'écart": each host comes back compliant,
  drifted (with the lines that don't hold), or undetermined. The hosts that
  drifted can then be selected in one click, so repairing is just running what
  you already wrote — and undoing it is the rollback above.

  Undetermined is a real answer, never rounded to "fine": some operations leave
  no state to compare (updating packages, rebooting), some platforms the probe
  doesn't speak, and reading the firewall would need privileges we don't ask
  for — a check that failed for lack of rights would report drift that isn't
  there. A line whose answer doesn't come back counts as undetermined too,
  rather than sending you to repair a machine nobody could look at.

  Checks run only when you ask, and every check a host needs travels in one
  command: nothing polls your fleet in the background.
- Hosts can be imported from an Ansible inventory, from Hosts → Add → Import an
  Ansible inventory. Both syntaxes are read — the INI-ish one and the YAML one —
  and which is which is decided from the file's content, since inventories are
  routinely called `hosts` or `prod` with no extension. `ansible_host`,
  `ansible_user` and `ansible_port` are picked up, with the same precedence
  Ansible itself applies: a value on the host's own line wins over its group's.
  Groups become tags, so `target tag: webservers` reaches them in fleet
  operations straight away. A line standing for many machines
  (`web[01:50].example.com`) is expanded, zero-padding included.

  Re-importing a changed inventory refreshes what it already created rather
  than adding a second copy of everything — matched on the inventory name, not
  on the address, because the address is exactly what an inventory edits when a
  machine moves. Your own edits survive: the label, the login, the folder and
  the credentials are yours, and a re-import only updates what the inventory
  owns. Renaming an entry in the inventory does create a new host, which is
  said here rather than left to be discovered.

  Anything the parser won't guess at — an alphabetic range, say — is listed
  with the reason instead of quietly dropped: a file that half-imported must
  not look complete.
- Redis connections can use TLS (`rediss://`), from a checkbox on the
  connection — and automatically for an imported ElastiCache group that has
  encryption in transit enabled.
- MongoDB connections can require TLS, with an optional path to a certificate
  bundle for servers whose authority isn't in the system trust store — which is
  what DocumentDB needs. Combining TLS with a tunnel additionally needs
  certificate checking turned off, because no certificate can match the tunnel's
  local address; the app says so instead of failing with a bare TLS error, and
  never makes that choice for you.
- A database connection can reach its server through AWS Session Manager
  instead of an SSH host, from the Tunnel picker on the connection form and in
  the AWS database import. Reaching a managed database no longer means keeping
  a bastion alive for it: the traffic still goes through an instance, but that
  instance needs no SSH server, no key of yours and no inbound port open — only
  the SSM agent and the IAM permission. Available for MySQL, PostgreSQL, Redis
  and MongoDB alike, which is what DocumentDB clusters wanted.

  A "Test the tunnel" button next to it opens a real session, tries one
  connection through it and closes it again, separating three answers rather
  than two: the tunnel reached the database, or it opened but the instance
  can't reach the database (a wrong endpoint or a security group — not
  credentials to go and re-check), or it never opened, with the CLI's own error
  and what to do about it. It sends nothing to the database, so it won't appear
  in its logs as a failed login.

  A connection that goes through a tunnel now says which one in the connections
  list, including for SSM. And when a tunnel dies under a live connection, the
  error says the tunnel went down rather than blaming the database for
  refusing.
- An Activity tab, answering "who did what, where, when" across the three
  trails the app already kept but could only be read separately: fleet runs,
  commands typed in a terminal, and session recordings. Filter by kind, by
  host, by period, or search the command text, then export what's on screen to
  CSV or JSON.

  The three sources keep their own files, their own caps and their own writers
  — nothing is merged on disk, so nothing has to be migrated the day one of
  them changes, and retention stays what each already applied. Command history
  gained a timestamp and a host to make this possible: entries written before
  that read as "date inconnue" rather than being given the date of the upgrade,
  and they sort last instead of being hidden by a period filter, because "we
  don't know when" and "nothing happened then" are different answers. A
  recording whose file has been moved or deleted is reported as missing rather
  than dropped from the list.
- Azure VMs and Google Cloud instances can be imported as hosts, alongside EC2,
  from Hosts → Add → Import from the cloud. Pick a subscription or a project,
  search by name, address, region, OS or tag, tick what you want. Addresses,
  location, power state and tags are filled in — plus the administrator login
  on Azure, which records one; GCP doesn't, so the batch login applies there.
  Labels and network tags both become tags, so `target tag: prod` reaches the
  imported fleet straight away.

  Re-importing refreshes what the provider owns — the address and the tags —
  and never touches what you decided: the label, the login, the port, the group
  and the credentials survive. Machines are matched on the provider's own
  resource identifier (the ARM id on Azure, the numeric instance id on GCP),
  which survives a rename, a restart and a change of address, so re-importing
  an account doesn't append a second copy of every machine.

  As with EC2, nothing asks for a cloud credential or stores one: every call
  goes through the `az` / `gcloud` CLI you already have configured, so your
  tenant, your MFA and your SSO keep working exactly as they do in your
  terminal.
- An Azure session that has expired can be renewed from inside the app, rather
  than being told to go and run `az login` in a terminal somewhere else. The
  error offers to sign in; the panel shows what the CLI prints while it waits,
  which is where the verification URL and, in device-code mode, the code
  itself appear. The tenant comes pre-filled from Azure's own error message,
  so there is no GUID to copy out of it.

  The same panel reaches a subscription in another directory, from "Add a
  subscription / switch account" — with a "sign out first" option, because
  `az login` otherwise reuses the cached account and you land on the same
  subscriptions again. Sign-in is the CLI's own: the token goes to `~/.azure`
  exactly as it would from a terminal, so your other tools see the same
  session, and this app still holds no credential of its own.
- Fourteen more keyboard shortcuts, all rebindable in Settings alongside the
  existing ones. `Ctrl` `1`…`8` go straight to a tab and `Ctrl` `9` to the last
  one, the way browsers do — until now the only way across was `Ctrl` `Tab`,
  one tab at a time. `Ctrl` `Shift` `E` reconnects the active tab, `Ctrl`
  `Shift` `S` starts or stops recording the session, `Ctrl` `Shift` `X` exports
  its scrollback, `Ctrl` `Shift` `B` turns broadcasting on and off, `Ctrl`
  `Shift` `N` opens a new host, and `Ctrl` `Shift` `O` / `A` / `Q` open fleet
  operations, activity and databases. All of them work from inside a terminal,
  which is where you are when you want them.

  On a French keyboard the number row needs `Shift` just to produce a digit, so
  `Ctrl` `1` used to be impossible to type. The digit shortcuts now read the
  physical key: `Ctrl` `1`, `Ctrl` `Shift` `1` and `Ctrl` `&` are the same
  shortcut, whichever layout you use.
- A Network diagnostics tab, from the sidebar next to fleet operations (or
  `Ctrl` `Shift` `D`). Pick an address, tick the checks — TCP, DNS, HTTP(S),
  ping, traceroute — and the machines to run them from: each one answers for
  itself, in a grid that fills in as results arrive. That is what separates
  "the service is down" from "that network can't reach it". Click any result
  to unfold the tool's own output.

  It also runs the other way round: from this machine against each of your
  saved hosts. That direction opens no SSH connection, so it still answers
  about a host that is itself the thing that has broken.

  Results say what they mean rather than pass or fail. A refusal (something
  answered and said no — you are on the right machine) is not a silence
  (nothing answered — a firewall, a security group, a missing route), an
  unresolved name is a DNS problem and not a network one, and a check no tool
  on that machine can perform says exactly that instead of looking like a
  failure — common in slim containers, which often ship no `ping` at all.
  Traceroute is reported as inconclusive when it doesn't complete, because most
  routers on the internet drop its probes: a trace full of asterisks says
  nothing about whether the destination is reachable.

  This replaces the "Test the reachability" dialog, which was one check of the
  same kind. Its two ways in still work: a host's menu opens the tab with that
  host preselected as the source, the command palette with this machine.
  Nothing is installed on any target — each check is a small script, so an SSH
  host, a Docker container, a Kubernetes pod and this machine all work without
  anything to set up.
- Several hosts can be edited at once, from "Sélectionner plusieurs hôtes…" in
  the Hosts panel: the login, the port, the group, the authentication, and tags
  to add or remove. Importing fifty machines from a subscription took one
  click; changing anything about them afterwards took fifty.

  **Only the fields you tick are written.** Everything else is left exactly as
  it is on each host, so an edit meant for the login can't quietly reset ports
  or groups — a write across fifty hosts is not something you undo by hand.
  Tags are added and removed rather than replaced, which keeps the labels an
  import wrote from the provider.
- The keychain says how many hosts authenticate with each key, and deleting one
  now names them and asks first. Removing a key used to break every host using
  it with nothing on screen to say which, or why — the kind of failure you
  spend an afternoon blaming on the server. Keys referenced by path rather than
  from the keychain aren't counted: those hosts keep working.
- Importing from Azure or GCP now also reports what has **disappeared**. Until
  now a re-import refreshed the machines still there and added the new ones,
  but a VM destroyed in the console stayed in your host list forever, and one
  created since the last import existed nowhere. The panel lists both, and can
  tick the new ones for you.

  It only speaks about the subscription or project you are looking at. A host
  imported from somewhere else — or before this existed — is counted and left
  alone rather than reported as gone: "not in this listing" is not the same
  claim as "no longer exists", and acting on the difference would eventually
  delete a live machine. Nothing is deleted for you in any case; the panel
  reports and you decide.
- Tunnels can be edited. Each one now offers "Modifier" where it used to offer
  "Supprimer", opening the same form it was created with, filled in — changing
  a port no longer means deleting the tunnel and typing all of it again.
  Deleting moved inside that form.

  Editing a tunnel that is running stops it, saves, and starts it again, so
  what the list says is always what the tunnel is actually doing; the form says
  so before you save, since connections travelling through it are cut. If it
  cannot start again — a port taken in the meantime, a host now unreachable —
  the change is still saved and the failure is reported as what it is.
- The left-hand button strip can be pared down to what you actually use, from
  Settings → Appearance → "Boutons de la barre latérale". Unticking a button
  removes it from the strip and nothing else: no feature is turned off, open
  tabs stay open, and the command palette still reaches everything. "Hôtes"
  stays put, since it is the way to a connection.

### Fixed
- Console windows no longer flash on Windows when something runs on this
  machine — a fleet run against the local terminal, a facts probe, a network
  diagnostic. Each target was its own process, so a run could open several in
  a row.
- A private key chosen from the keychain was not saved with the host. The key's
  identifier never reached storage, so the link was lost and the passphrase was
  filed under the host instead of the key. Hosts saved before this keep working
  and pick their key back up.
- Clicking beside the Azure sign-in panel closed the import panel behind it as
  well, taking the chosen subscription and the listed VMs with it. The two are
  stacked, and the click reached both.

### Changed
- Terminal keystrokes travel to the session as raw bytes instead of being
  base64-encoded first, which was the app's most frequent call and carried
  about a third more data than it had to.
- AWS panels show account names immediately instead of pausing on them. The
  three panels that name accounts each waited on a full round of `aws` calls
  every time they opened; they now display the last known names at once and
  refresh in the background, replacing them if anything changed. The very
  first time still shows account numbers for a few seconds, since there is
  nothing to remember yet.

  That round is also much shorter: resolving names asked the CLI for each
  account's *roles* as well, one call per account, for information no name
  needs. An organisation with twenty accounts made twenty-one calls where one
  had already answered. Signed out or offline, the names last seen are kept on
  screen rather than falling back to numbers.

## [2.4.0] - 2026-07-27

### Added
- Redis and MongoDB in the database client, alongside MySQL/PostgreSQL/SQLite.
- SQL client: an Export tab, dumping a database or selected tables to a local
  file or straight onto a saved SSH host.
- A diagnostic log file (one per day, last 7 kept). Its location is shown in
  Settings → General — until now the app wrote its diagnostics to a console
  that doesn't exist in the shipped Windows build, so nothing was recoverable
  when something went wrong.
- Settings → Appearance: "Terminal GPU acceleration" (on by default) and a
  render-performance readout, to compare both renderers on your own machine.
- macOS builds are now produced on release. (Corrected after the fact: this
  entry originally said "for Apple Silicon and Intel", but the Intel job of
  that release never got a runner and was cancelled, so only the Apple
  Silicon `.dmg` shipped. macOS builds are also unsigned — macOS reports them
  as damaged on first launch; see the README for the workaround.)

### Changed
- SSH connections are shared between everything that talks to the same host.
  A terminal tab, a transfer pane, a tunnel and a tunnelled database session
  used to open one full connection each — three handshakes for three tabs, and
  three times that again through two bastions.
- A host's Docker daemon connection is kept instead of being rebuilt on every
  poll: a Docker-over-SSH host was paying a complete SSH handshake twice a
  minute, indefinitely, just to display a container count.
- Query results only render the visible rows, so a large result set no longer
  builds tens of thousands of table cells at once.

### Fixed
- An unexpected error in the interface now shows a recoverable screen with
  copyable details, instead of a blank window.

### Note
- Windows and macOS builds are still unsigned: SmartScreen warns on first
  run, and macOS requires right-click → Open. See `RELEASING.md`.

## [2.3.0] - 2026-07-22

### Added
- Kubernetes exec: real backend (terminal, file browsing, fleet target,
  adaptive snippets) — previously UI-only scaffolding with example data.
- Importing a host or a full workspace now strips startup snippets/env vars
  from the incoming file by default (opt-in checkbox to keep them) — these
  used to run automatically on the first connection, without review.
- `SECURITY.md` — private vulnerability reporting via GitHub.

### Changed
- Terminal and RDP output stream over a binary IPC channel instead of
  JSON+base64 events, reducing overhead on high-output sessions.
- Terminal fonts trimmed to latin/latin-ext subsets (~1.2 MB → ~640 KB of
  embedded font assets).
- The RDP viewer, file transfer, fleet operations tabs, and most sidebar
  panels now load on demand instead of being bundled into the app's
  initial chunk.

### Fixed
- A Kubernetes-exec terminal tab restored after an app restart could
  silently attempt an SSH connection instead of reconnecting to its pod
  (same for a Docker-exec transfer tab's container).
- A fleet operation targeting a Docker or Kubernetes container no longer
  risks silently misreading an unrelated host's fields when a target's
  host kind doesn't actually match.

## Earlier versions

Not tracked here — see
[GitHub Releases](https://github.com/GulliGulli28/Guiterm/releases) for the
history up to this point.
