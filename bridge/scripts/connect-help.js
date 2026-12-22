'use strict';
// Texte affiché à la fin de l'installation : comment relier l'agent (Orca, Claude Code) au serveur local.
// Pur (testé) : ne lit ni n'écrit rien.

const SERVER_NAME = 'orca-external-browser';

function mcpUrl(port) { return `http://127.0.0.1:${port}/mcp`; }

/** Lignes à afficher. `token` = mcpToken de CETTE machine. */
function connectHelp({ port, token }) {
  const url = mcpUrl(port);
  return [
    '',
    '=== Relier votre agent (une seule fois) ===',
    '',
    'A) Dans Orca : Réglages (Settings) > MCP servers > Add a server, puis remplissez :',
    `     Nom (Name)      : ${SERVER_NAME}`,
    `     Adresse (URL)   : ${url}`,
    '     En-tête (Headers) : nom  Authorization',
    `                         valeur  Bearer ${token}`,
    '   Enregistrez, puis ouvrez une nouvelle session d\'agent.',
    '',
    'B) Ou, pour Claude Code (aussi dans un terminal d\'Orca), collez cette commande :',
    `     claude mcp add --scope user --transport http ${SERVER_NAME} ${url} --header "Authorization: Bearer ${token}"`,
    '',
    'Cette clé est secrète : ne la partagez avec personne.',
  ];
}

module.exports = { connectHelp, mcpUrl, SERVER_NAME };
