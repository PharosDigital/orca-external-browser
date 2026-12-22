# Orca External Browser

Une extension pour **Google Chrome** et **Opera** (Opera One, Opera Neon), accompagnée d'un petit serveur local. Ensemble, ils permettent à votre agent IA (par exemple **Claude Code**, ou les agents lancés depuis **Orca**) d'utiliser votre navigateur **en arrière-plan** : ouvrir une page, la lire, cliquer, remplir un formulaire… sans prendre le contrôle de votre écran.

## Ce que l'extension peut voir et faire (à lire)

> L'extension peut lire et piloter **uniquement les onglets rangés dans son groupe d'onglets « Orca External Browser »**, avec vos sessions de connexion (cookies) : si vous êtes connecté à un site, l'agent l'est aussi dans ces onglets. Elle ne transmet rien de vos autres onglets à l'agent et n'envoie **rien sur Internet** : elle ne parle qu'au serveur installé sur **votre** ordinateur, protégé par des clés secrètes générées chez vous à l'installation. Personne d'autre (ni l'auteur de ce dépôt, ni un autre utilisateur) n'y a accès.

En détail :
- **Ce qu'elle fait** : ouvrir des onglets (en arrière-plan, dans son groupe), lire leur contenu, cliquer, taper du texte, faire défiler, prendre une capture de l'onglet, fermer ses onglets.
- **Permissions demandées** : Chrome affiche « lire et modifier toutes vos données sur tous les sites », car l'agent doit pouvoir agir sur n'importe quel site ouvert dans son groupe. Le code n'agit et ne lit que dans les onglets du groupe (vous pouvez le vérifier : tout est dans le dossier `extension/`).
- **Ce qu'elle ne fait pas** : toucher à vos onglets hors du groupe, enregistrer des fichiers téléchargés, ouvrir les pages internes du navigateur (`chrome://…`), visiter des adresses de votre réseau local, exécuter du code JavaScript arbitraire (désactivé par défaut).
- **Vous gardez la main** : dès que vous cliquez ou tapez dans un onglet du groupe, l'agent se met en pause sur cet onglet. Le bouton **Stop** (bandeau de la page ou panneau de l'extension) coupe tout.
- **Confidentialité** : aucune télémétrie, aucune statistique, aucun serveur externe. Le serveur local n'écoute que sur `127.0.0.1` (votre ordinateur seul). Les clés secrètes sont créées sur votre machine lors de l'installation et ne sont jamais incluses dans ce dépôt.
- **Conseil** : utilisez de préférence un **profil de navigateur dédié** (sans vos mails ni votre banque), ou mettez vos sites sensibles « en pause » dans le panneau de l'extension.

## Comment ça marche

```
 Votre agent (Orca, Claude Code…)
        │  http://127.0.0.1:47811/mcp  + clé secrète « MCP »
        ▼
 Serveur local Orca External Browser (petit programme Node.js, sur VOTRE ordinateur)
        │  ws://127.0.0.1:47812  + clé secrète « extension »
        ▼
 Chrome / Opera ── extension « Orca External Browser »
        └── n'agit QUE dans le groupe d'onglets « Orca External Browser »
```

**Le « serveur local », c'est juste un petit programme qui tourne sur votre propre PC**, à côté de votre navigateur. Il n'y a **aucun serveur à louer**, aucun compte à créer, rien sur Internet : `install.cmd` l'installe et le lance pour vous, puis Windows le relance tout seul à chaque ouverture de session. Votre agent (dans Orca, sur le même PC) lui parle à l'adresse `127.0.0.1`, qui veut dire « cet ordinateur-ci ».

## Installation

Il faut d'abord **Node.js** (version 20 ou plus récente), le moteur qui fait tourner le petit programme : téléchargez la version « LTS » sur [nodejs.org](https://nodejs.org) et installez-la normalement (bouton « Suivant » jusqu'au bout).

Puis récupérez ce dossier : sur GitHub, bouton vert **Code → Download ZIP**. **Décompressez le ZIP** (Windows : clic droit sur le fichier → **Extraire tout…**). Ne lancez pas les scripts directement depuis le ZIP.

### Windows (avec Orca sur le même PC)

1. **Installer** : dans le dossier extrait, double-cliquez sur **`install.cmd`** (pas besoin d'être administrateur).
   - Si Windows affiche « Windows a protégé votre ordinateur » : cliquez sur **Informations complémentaires**, puis **Exécuter quand même**.
   - Une fenêtre noire s'ouvre et **reste ouverte** à la fin (« Appuyez sur une touche pour continuer… ») : prenez le temps de lire et de copier ce qui est affiché avant de la fermer.
   - Si Node.js n'est pas installé, ou si quelque chose échoue, la fenêtre le dit et reste ouverte aussi.

   Le script :
   - installe le petit programme dans `%LOCALAPPDATA%\orca-external-browser` ;
   - crée vos clés secrètes dans `%APPDATA%\orca-external-browser\config.json` (lisible par votre compte seulement) ;
   - prépare l'extension dans `%USERPROFILE%\orca-external-browser\extension` ;
   - le démarre tout de suite, et le fait redémarrer automatiquement à chaque ouverture de session Windows ;
   - affiche à la fin **les informations à coller dans Orca** (voir « Relier Orca » plus bas).
2. **Ajouter l'extension** au navigateur (voir ci-dessous).
3. **Relier Orca** (voir plus bas).

### macOS / Linux

1. Ouvrez un Terminal dans le dossier décompressé, puis :
   ```sh
   sh install.sh
   ```
   Le script installe le petit programme dans `~/.local/share/orca-external-browser`, crée vos clés secrètes dans `~/.config/orca-external-browser/config.json` (lisible par vous seul) et affiche les informations pour relier Orca ou Claude Code.
2. Lancez le serveur (à refaire après chaque redémarrage de l'ordinateur, et laissez la fenêtre ouverte) :
   ```sh
   sh start.sh
   ```

### Ajouter l'extension au navigateur (une seule fois)

L'extension se trouve dans le dossier indiqué à la fin de l'installation :
- Windows : `%USERPROFILE%\orca-external-browser\extension` (par ex. `C:\Users\<vous>\orca-external-browser\extension`)
- macOS / Linux : `~/.local/share/orca-external-browser/extension`

Puis :
- **Google Chrome** : ouvrez `chrome://extensions` → activez **« Mode développeur »** (en haut à droite) → **« Charger l'extension non empaquetée »** → choisissez ce dossier.
- **Opera / Opera Neon** : ouvrez `opera://extensions` → activez **« Mode développeur »** → **« Charger l'extension non empaquetée »** → même dossier.

L'icône de l'extension affiche **ON** quand elle est reliée au serveur. Cliquez dessus pour ouvrir son panneau (état, onglets pilotés, bouton Stop, sites en pause).

> Important : chargez le dossier **installé** (ci-dessus), pas le dossier téléchargé : c'est lui qui contient vos clés.

### Relier Orca (ou Claude Code) à l'extension

À la fin de l'installation, la fenêtre affiche un bloc **« Relier votre agent »** avec **votre** clé secrète (une longue suite de lettres et de chiffres, notée `<clé>` ci-dessous). Une seule des deux méthodes suffit.

**A) Dans Orca (recommandé)** : ouvrez les **Réglages d'Orca (Settings)** → section **MCP servers** → **Add a server**, puis remplissez :

| Champ | À saisir |
|---|---|
| Nom (Name) | `orca-external-browser` |
| Adresse (URL) | `http://127.0.0.1:47811/mcp` |
| En-tête (Headers) | nom : `Authorization` — valeur : `Bearer <clé>` (le mot `Bearer`, une espace, puis votre clé) |

Enregistrez. Le serveur est alors proposé à vos agents dans Orca ; ouvrez une **nouvelle** session d'agent pour qu'il en dispose (les sessions déjà ouvertes ne le voient pas). Les libellés exacts peuvent varier un peu selon la version d'Orca.

**B) Avec Claude Code** (dans un terminal d'Orca ou de Windows) : collez la commande affichée, du type :

```sh
claude mcp add --scope user --transport http orca-external-browser http://127.0.0.1:47811/mcp --header "Authorization: Bearer <clé>"
```

Elle s'applique à toutes vos sessions Claude Code, y compris celles lancées depuis Orca. Vérifiez avec `claude mcp list`. (Orca peut aussi repérer ce serveur dans la configuration de Claude Code et proposer de le « déplacer vers Orca » pour l'offrir à tous vos agents.)

Ne partagez jamais cette clé. Si vous avez fermé la fenêtre trop vite, la clé est dans `%APPDATA%\orca-external-browser\config.json` (ligne `mcpToken`) ; vous pouvez aussi relancer `install.cmd`, qui garde la même clé et la réaffiche.

Pour un autre client MCP : URL `http://127.0.0.1:47811/mcp`, transport *Streamable HTTP*, en-tête `Authorization: Bearer <mcpToken>`.

### Essayer

Dans une nouvelle session d'agent, demandez : « Ouvre https://example.com dans le navigateur et dis-moi ce qui est écrit. » Un onglet apparaît dans le groupe « Orca External Browser », sans passer au premier plan.

## Mise à jour

Téléchargez la nouvelle version, relancez `install.cmd` (Windows) ou `sh install.sh` (macOS / Linux) : vos clés sont conservées. Puis cliquez sur **« Recharger »** sur la carte de l'extension dans `chrome://extensions` (ou `opera://extensions`).

## Arrêter / désinstaller

- **Pause immédiate** : bouton **Stop / Déconnecter** du panneau de l'extension (« Réactiver » pour reprendre).
- **Changer les clés** : `install.cmd --rotate-tokens` (ou `sh install.sh --rotate-tokens`), puis « Reconnecter » dans le panneau de l'extension, et remplacer la clé dans Orca (Réglages → MCP servers) ou refaire la commande `claude mcp add` (après `claude mcp remove orca-external-browser`).
- **Désinstaller sous Windows** : double-cliquez sur `uninstall.cmd` (ajoutez `--purge` pour supprimer aussi les clés), puis retirez l'extension dans `chrome://extensions`.
- **Désinstaller sous macOS / Linux** : arrêtez `start.sh` (Ctrl+C), supprimez `~/.local/share/orca-external-browser` et `~/.config/orca-external-browser`, puis retirez l'extension.
- Dans tous les cas : retirez `orca-external-browser` dans Orca (Réglages → MCP servers) et/ou lancez `claude mcp remove orca-external-browser`.

## Réglages (facultatif)

Dans `config.json` (redémarrer le serveur ensuite) :
- `"tabIdleCloseMin": 10` — un onglet de l'agent inutilisé depuis 10 min est fermé (0 = jamais) ;
- `"protectedUrls": []` — domaines ou morceaux d'adresse que l'agent ne doit jamais fermer ni réutiliser (ex. `["mail.example.com"]`) ;
- `"autoResumeAfterIdleSec": 20` — délai avant que l'agent reprenne un onglet où vous avez cliqué (0 = jamais tout seul) ;
- `"allowEval": false` — l'outil `browser_eval` (JavaScript arbitraire dans la page) reste désactivé ; à n'activer qu'en connaissance de cause (`install.cmd --allow-eval`).

**Accès depuis une autre machine** : désactivé par défaut. Si vous voulez qu'un agent tournant sur un autre de **vos** appareils l'utilise via votre propre réseau Tailscale, relancez l'installation avec `--tailscale-ip <votre IP Tailscale 100.x.y.z>`. Toute machine de votre réseau Tailscale qui possède la clé MCP pourra alors piloter le navigateur : ne l'activez que sur un réseau qui n'appartient qu'à vous.

## À savoir selon le navigateur

- **Chrome** affiche « Orca External Browser a commencé le débogage de ce navigateur » pendant que l'agent travaille : c'est normal (l'extension utilise l'outil de débogage de Chrome pour cliquer sans voler le focus). Cliquer sur « Annuler » met l'agent en pause.
- **Chrome** mémorise et synchronise les groupes d'onglets : un profil dédié sans synchronisation est conseillé.
- **Opera One** n'accepte pas un groupe d'un seul onglet : le premier onglet de l'agent reste hors groupe, le groupe apparaît au deuxième.
- **Opera Neon** interdit aux extensions de lire Google, Bing, DuckDuckGo et Qwant : l'agent doit chercher sur `search.brave.com` ou `www.startpage.com`.

## Outils disponibles pour l'agent

`browser_new_tab`, `browser_navigate`, `browser_snapshot` (lecture structurée de la page), `browser_click`, `browser_hover`, `browser_type`, `browser_press_key`, `browser_select_option`, `browser_scroll`, `browser_wait_for`, `browser_batch`, `browser_handle_dialog`, `browser_screenshot`, `browser_get_text`, `browser_get_html`, `browser_go_back`, `browser_go_forward`, `browser_reload`, `browser_keep`, `browser_resume`, `browser_close_tab`, `browser_tabs`, `browser_status`, et `browser_eval` (désactivé par défaut).

## Sécurité (résumé technique)

- Le serveur n'écoute que sur `127.0.0.1` (et, seulement si vous le demandez, sur votre IP Tailscale). Toute autre adresse est refusée au démarrage.
- Accès MCP : clé de 256 bits générée localement, comparée en temps constant. Les requêtes venant d'une page web sont refusées.
- Extension ↔ serveur : authentification mutuelle (HMAC) avec une seconde clé locale ; la clé ne circule jamais.
- Destinations : `http(s)` seulement ; adresses locales et privées refusées par défaut, même après redirection.
- Le texte des pages est transmis à l'agent comme une donnée non fiable, jamais comme une instruction.
- Aucune télémétrie, aucune mise à jour automatique depuis Internet, aucun serveur tiers.

## Développement

```sh
npm test        # tests unitaires (node:test)
npm run check   # vérification syntaxique de l'extension
CHROME=/chemin/vers/chrome test-browser/up.sh && node test-browser/smoke.js   # suite de fumée dans un vrai Chrome (Linux, Xvfb)
```

Structure : `extension/` (service worker, agent injecté dans les pages, panneau), `bridge/src/` (serveur MCP local), `bridge/scripts/` (installation, désinstallation).
