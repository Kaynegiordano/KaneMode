// Fenêtre « Nouveautés » : résumé clair des fonctions majeures de la version installée,
// consultable à tout moment depuis Paramètres → Système et signalé discrètement après une mise à jour.
import { t } from './i18n.js';
import { esc } from './core.js';
import { dialog } from './widgets.js';

export async function showWhatsNew(version = '5.1.0') {
  const items = [
    [t('Suite Performances Consoles AMD'), t('Game Booster temps réel (EcoQoS), purge RAM Standby avant chaque jeu, résolution + RSR et budget CPU/GPU (Boost + EPP) par jeu, tableau de bord Windows réversible, cache shaders AMD, diagnostic VRAM et contrôle universel RyzenAdj optionnel.')],
    [t('Boutique · Pour vous & accueil épuré'), t('Tout ce qui touche aux boutiques, bons plans, comparateur Steam / GOG / Epic, liste de souhaits et plateformes installées est réuni dans Boutique · Pour vous.')],
    [t('Remapping & Gyroscope par jeu'), t('Profils de boutons/sticks (préréglages + touches perso) et viseur gyro-souris (DualSense, DualShock 4, Switch Pro et capteur intégré ROG Ally) par jeu.')],
    [t('Musique de fiche & Déplacement de jeux'), t('Bande-son ambiante avec fondu doux sur chaque fiche de jeu, et déplacement sécurisé des jeux entre disques (natif Steam ou jonction NTFS transparente).')],
    [t('Consoles & Cloud Gaming'), t('Détection directe de Chiaki-ng / PXPlay (PS5 / PS4), Better xCloud (Xbox Cloud & Remote Play en plein écran), GeForce NOW, Boosteroid et Amazon Luna.')],
    [t('Smart Launch, Auto-TDP & Clavier Select + Y'), t('Gestion automatique des fenêtres bloquantes au lancement, régulation dynamique des watts vers votre cible d’images/s, clavier virtuel système et batterie des manettes.')],
  ];
  const html = items.map(([title, desc]) => `<b>• ${esc(title)}</b> — ${esc(desc)}`).join('<br><br>');
  await dialog({
    title: t('Nouveautés de KaneMode {v}', { v: version }),
    text: html,
    buttons: [{ label: t('Fermer'), value: null, primary: true }],
  });
}
