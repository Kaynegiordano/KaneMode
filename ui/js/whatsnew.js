// Fenêtre « Nouveautés » : résumé clair des fonctions majeures de la version installée,
// consultable à tout moment depuis Paramètres → Système et signalé discrètement après une mise à jour.
import { t } from './i18n.js';
import { esc } from './core.js';
import { dialog } from './widgets.js';

export async function showWhatsNew(version = '4.46.0') {
  const items = [
    [t('Boutique · Pour vous'), t('Sélection personnalisée d’après vos genres les plus joués (jeux déjà possédés masqués), comparateur Steam / GOG / Epic et liste de souhaits.')],
    [t('Smart Launch Watcher'), t('Détection immédiate des fenêtres bloquantes au lancement (UAC, EULA, conflit cloud, anti-triche, redistribuables) avec activation temporaire du mode souris.')],
    [t('Auto-TDP dynamique'), t('Régulation automatique des watts en jeu pour tenir votre cible d’images/s (30, 40, 45, 60 i/s) et économiser la batterie.')],
    [t('Clavier virtuel système'), t('Accessible partout par-dessus les jeux et lanceurs via Select + Y, l’accès rapide ou le widget Game Bar, sans voler le focus.')],
    [t('Batterie des manettes'), t('Niveau en direct dans la barre d’état et l’accès rapide pour les manettes sans fil Xbox, DualSense, DualShock 4 et Switch, avec alerte sous 20 %.')],
    [t('Watchdog de veille & Cloud'), t('Vérification automatique des manettes, de HidHide, du TDP et de l’hôte au réveil, plus ajout en 1 clic des services Cloud Gaming.')],
  ];
  const html = items.map(([title, desc]) => `<b>• ${esc(title)}</b> — ${esc(desc)}`).join('<br><br>');
  await dialog({
    title: t('Nouveautés de KaneMode {v}', { v: version }),
    text: html,
    buttons: [{ label: t('Fermer'), value: null, primary: true }],
  });
}
