# Colis Relais — enlèvement de colis à domicile

Plateforme complète : réservation client, suivi, tournée livreur, administration.
Node.js pur (aucune dépendance à installer), base SQLite intégrée.

## Pages
| Adresse | Pour qui | Rôle |
|---|---|---|
| `/` | Clients | Réserver un enlèvement (transporteur, nb de colis, étiquette, créneau, adresse, paiement) |
| `/suivi.html` | Clients | Suivre ou annuler avec le code à 8 caractères |
| `/livreur` | Livreurs (PIN) | Tournée du jour : appeler, itinéraire, « récupéré », « déposé » + photo du reçu, encaissement |
| `/admin` | Toi (mot de passe) | Tableau de bord, commandes, changement de statut, export CSV, réglages (prix, zone, créneaux, transporteurs) |
| `/conditions.html` | Tous | Conditions du service (modèle à compléter) |

## Tester en local
```bash
node --version        # doit afficher v22.5 ou plus
npm start             # puis ouvrir http://localhost:3000
```
Admin : `admin123` · Livreur : `1234` (valeurs par défaut, à changer).

## Mettre en ligne sur Render
1. Mets ce dossier sur un dépôt GitHub.
2. Sur Render : **New → Web Service** → choisis le dépôt.
   - Runtime : **Node** · Build command : `echo ok` · Start command : `npm start`
3. **Disque persistant (indispensable)** : onglet *Disks* → Add disk, mount path `/var/data`, 1 Go.
   Sans disque, les commandes sont effacées à chaque redéploiement (le disque demande une offre payante, ~7 $/mois).
4. Variables d'environnement :

| Variable | Valeur |
|---|---|
| `DATA_DIR` | `/var/data` |
| `ADMIN_PASSWORD` | un mot de passe solide |
| `DRIVER_PIN` | le code des livreurs |
| `SESSION_SECRET` | une longue chaîne aléatoire |
| `PUBLIC_URL` | l'adresse du site, ex. `https://colis-relais.onrender.com` |
| `STRIPE_SECRET_KEY` | *(facultatif)* `sk_live_...` pour activer le paiement par carte |
| `NODE_VERSION` | `22` |

5. Connecte-toi sur `/admin` → **Réglages** : nom, codes postaux, prix, créneaux, contact.

## Mode liste d'attente
Activé par défaut : les visiteurs s'inscrivent (transporteur, nb de colis, adresse, contact) sans créneau ni paiement.
L'admin affiche le nombre d'inscrits et leur répartition par code postal.
Le jour du lancement : `/admin` → Réglages → décoche « Mode liste d'attente » → Enregistrer. Le site redevient une réservation normale.

## Paiement par carte (Stripe)
Ajoute `STRIPE_SECRET_KEY` : le choix « Carte bancaire » apparaît automatiquement.
Le client paie sur la page Stripe ; la commande passe en « Confirmée / Payée » à son retour.
Teste d'abord avec une clé `sk_test_...` et la carte `4242 4242 4242 4242`.
Les remboursements après annulation se font depuis le tableau de bord Stripe (puis passe le paiement en « Remboursée » dans l'admin).

## Sauvegarde
Toutes les données sont dans `DATA_DIR` (`colis.db` + dossier `uploads/`). Exporte aussi régulièrement le CSV depuis l'admin.

## Pistes d'évolution
- SMS / email de confirmation (Brevo, Twilio)
- Plusieurs livreurs avec leurs propres comptes
- Créneaux bloqués à la main (jours fériés, vacances)
- Webhook Stripe pour confirmer même si le client ferme la page après paiement
