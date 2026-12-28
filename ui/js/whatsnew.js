// Fenêtre « Nouveautés » : résumé clair des fonctions majeures de la version installée,
// consultable à tout moment depuis Paramètres → Système et signalé discrètement après une mise à jour.
import { t } from './i18n.js';
import { esc } from './core.js';
import { dialog } from './widgets.js';

export async function showWhatsNew(version = '5.1.14') {
  const items = [
    [t('Correction Game Bar, accès direct au 120 Hz & Raccourcis manettes'), t('La Game Bar et ses widgets (dont le widget KaneMode) ne sont plus refermés involontairement par une reprise de focus de KaneMode, la fréquence de l’écran (60 / 120 Hz+) est toujours accessible dans l’accès rapide et dans Paramètres → Son et image, les changements de fréquence et de résolution conservent le 120 Hz sans retomber à 60 Hz, les cibles Auto-TDP / Fluidité ×2 montent jusqu’à 120 i/s, et un nouvel onglet Paramètres → Raccourcis manettes (aussi accessible depuis l’accès rapide) affiche tous les raccourcis adaptés à votre manette (ROG Ally / Ally X, Xbox, PlayStation, Nintendo).')],
    [t('Fluidité ×2 par jeu (AFMF 2.1 calibré ROG Ally X) & Streaming VRR 120 Hz'), t('Nouveau mode « Fluidité ×2 » par jeu inspiré de MAKO : active AMD AFMF 2.1 (profil iGPU Performance + anti-bavure + mises à niveau FidelityFX) ou NVIDIA Smooth Motion uniquement lorsque le jeu est au premier plan, cale les vraies images sur la fenêtre FreeSync VRR (45×2 → 90 i/s ou 58×2 → 116 i/s), évite tout doublon avec OptiScaler FG et coupe tout dès le retour aux menus (compatible jeux à anti-triche). Moteur KanePlay optimisé pour le VRR 120 Hz sans scan Wi-Fi ni EcoQoS.')],
    [t('4 modes de performance simplifiés, Magpie automatique & 30 W ROG Ally X'), t('Interface de performance refondue autour de 4 modes clairs (Autonomie, Équilibré, Performant, Personnalisé) dans l’accès rapide et sur chaque fiche de jeu, déblocage automatique du 30 W dès que le chargeur est suffisant sur ROG Ally / Ally X (y compris chargeurs USB-C PD 65 W+), et pilotage 100 % intégré de Magpie par jeu (démarrage silencieux, zéro fenêtre externe).')],
    [t('Performances ROG Ally X, zéro surcharge en jeu & démarrage sécurisé'), t('Correctif critique de démarrage parallèle sur ROG Ally X, suspension automatique de WebView2 et des tâches d’arrière-plan pendant les jeux, enveloppes TDP AMD réalistes (sPPT/fPPT), CPU Boost adaptatif, Auto-TDP affiné, respect du VRR 120 Hz, démarrage/réveil accélérés et navigation 120 Hz sans saccade.')],
    [t('Boutique « Pour vous » multi-boutiques & comparateur étendu'), t('Promotions et comparateur élargis à Epic Games Store (promos payantes + gratuits), Ubisoft Store, Fanatical, Gamesplanet, GreenManGaming, GamersGate, GameBillet, WinGameStore et IndieGala avec conversion automatique en €, raccourcis 1 clic vers Instant Gaming, GG.deals, EA et Xbox, et support facultatif d’une clé gratuite IsThereAnyDeal (prix exacts en €, EA App, Humble Store, Xbox et plus bas historique).')],
    [t('Fiabilité manette intégrée au démarrage & panne de batterie externe'), t('Démarrage garanti en mode manette (plus de coupure OrdreManettes intempestive ni de bascule en mode clavier/souris), purge active des manettes Bluetooth/BLE éteintes faute de batterie, reprise immédiate de la manette intégrée au premier bouton pressé sur la console, continuité sans coupure en plein jeu et retour automatique en Joueur 1 (XInput 0).')],
    [t('Multitâche manette intégrée, priorité manette externe & Accueil'), t('La manette intégrée ROG Ally / Ally X reste pleinement active pendant le Multitâche (HidHide libéré et Mode Manette Xbox maintenu automatiquement), une manette externe prend automatiquement le dessus dès qu’elle se connecte (la manette intégrée reprend à sa déconnexion), le menu KaneMode est épuré et les boutiques s’affichent en bas de l’Accueil.')],
    [t('Manette ROG Ally / Ally X auto-réparée & Bibliothèque A–Z'), t('Forçage matériel automatique du Mode Manette Xbox dans le microcontrôleur ASUS (croix directionnelle et Select/Start toujours actifs même si Armoury Crate bascule en Mode Bureau), accès direct aux boutiques Steam / Epic / GOG et grosses lettres repères A–Z dans la Bibliothèque.')],
    [t('Suite Performances Consoles AMD'), t('Profils 1 clic par jeu (Fluidité max 900p + RSR, Boost extrême 720p, Fluide & Autonomie), priorité GPU automatique, Game Booster temps réel (EcoQoS), purge RAM Standby, tableau de bord Windows réversible, cache shaders AMD, diagnostic VRAM et contrôle universel RyzenAdj optionnel.')],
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
