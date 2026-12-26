import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { Notification } from './notification.model';
import { PushService } from './push.service';
import type { Vente } from '../vente/vente.model';
import { Utilisateur, UserRole } from '../utilisateur/utilisateur.model';

const fcfa = (amount: number | string) => `${Number(amount || 0).toLocaleString('fr-FR')} FCFA`;

@Injectable()
export class NotificationService {
  private readonly logger = new Logger(NotificationService.name);

  constructor(
    @InjectRepository(Notification) private readonly notifications: Repository<Notification>,
    private readonly push: PushService,
  ) {}

  async listForUser(userId: number) {
    const [items, rows] = await Promise.all([
      this.notifications.find({ where: { userId }, order: { createdAt: 'DESC', id: 'DESC' }, take: 40 }),
      // Compté en base : la liste est limitée à 40, pas les non lues. Le détail par type alimente les chiffres du menu.
      this.notifications.createQueryBuilder('notification')
        .select('notification.type', 'type').addSelect('COUNT(*)', 'count')
        .where('notification.userId = :userId AND notification.readAt IS NULL', { userId })
        .groupBy('notification.type').getRawMany<{ type: string; count: string }>(),
    ]);
    const unreadByType = Object.fromEntries(rows.map((row) => [row.type, Number(row.count)]));
    return { items, unreadCount: rows.reduce((total, row) => total + Number(row.count), 0), unreadByType };
  }

  async markRead(userId: number, id: number) {
    await this.notifications.update({ id, userId }, { readAt: new Date() });
    return this.listForUser(userId);
  }

  async markAllRead(userId: number, types?: string[]) {
    await this.notifications.update({ userId, readAt: IsNull(), ...(types ? { type: In(types) } : {}) }, { readAt: new Date() });
    return this.listForUser(userId);
  }

  async notifyOrderPaid(sale: Vente) {
    if (sale.utilisateurId) await this.insertOnce({
      userId: sale.utilisateurId,
      eventKey: `sale-${sale.id}-paid`,
      type: 'order_paid',
      title: 'Commande confirmée',
      message: `Votre commande ${sale.reference || `#${sale.id}`} est payée.`,
      referenceId: sale.id,
    });
    const sellers = new Map<number, string[]>();
    for (const product of sale.produits ?? []) {
      if (!product.proprietaireId) continue;
      const names = sellers.get(product.proprietaireId) ?? [];
      names.push(product.nom);
      sellers.set(product.proprietaireId, names);
    }
    for (const [userId, names] of sellers) await this.insertOnce({
      userId,
      eventKey: `sale-${sale.id}-received`,
      type: 'order_received',
      title: 'Nouvelle commande payée',
      message: `Commande ${sale.reference || `#${sale.id}`} : ${names.join(', ')}.`,
      referenceId: sale.id,
    });
    await this.notifyAdmins(`admin-sale-${sale.id}-paid`, 'admin_order', 'Nouvelle commande payée',
      `Commande ${sale.reference || `#${sale.id}`} : ${fcfa(sale.prix_total)}, ${sale.modeLivraison === 'livraison' ? 'à livrer' : 'retrait en boutique'}.`, sale.id);
  }

  async notifyRefund(sale: Vente) {
    const recipients = new Set<number>();
    if (sale.utilisateurId) recipients.add(sale.utilisateurId);
    for (const product of sale.produits ?? []) if (product.proprietaireId) recipients.add(product.proprietaireId);
    for (const userId of recipients) await this.insertOnce({
      userId,
      eventKey: `sale-${sale.id}-refunded`,
      type: 'order_refunded',
      title: 'Commande remboursée',
      message: `La commande ${sale.reference || `#${sale.id}`} a été remboursée.`,
      referenceId: sale.id,
    });
    await this.notifyAdmins(`admin-sale-${sale.id}-refunded`, 'admin_refund', 'Commande remboursée',
      `La commande ${sale.reference || `#${sale.id}`} (${fcfa(sale.prix_total)}) a été remboursée.`, sale.id);
  }

  async notifyHandoverConfirmed(saleId: number, customerId: number, merchantId: number, amount: number) {
    const message = `La remise de la commande #${saleId} est confirmée (${Number(amount).toLocaleString('fr-FR')} XOF).`;
    for (const userId of new Set([customerId, merchantId])) await this.insertOnce({
      userId,
      eventKey: `sale-${saleId}-handover-${merchantId}`,
      type: 'handover_confirmed',
      title: 'Remise de commande confirmée',
      message,
      referenceId: saleId,
      // Le client a le colis en main : seul le vendeur a besoin d'être alerté.
    }, userId === merchantId);
  }

  async notifyMissionApplication(merchantId: number, missionId: number, candidateId: number, missionTitle: string) {
    await this.insertOnce({
      userId: merchantId,
      eventKey: `mission-${missionId}-candidate-${candidateId}-applied`,
      type: 'mission_application',
      title: 'Nouvelle candidature',
      message: `Une nouvelle candidature a été reçue pour « ${missionTitle} ».`,
      referenceId: missionId,
    });
  }

  async notifyMissionApplicationStatus(candidateId: number, missionId: number, missionTitle: string, accepted: boolean) {
    await this.insertOnce({
      userId: candidateId,
      eventKey: `mission-${missionId}-application-${accepted ? 'accepted' : 'refused'}-${Date.now()}`,
      type: accepted ? 'mission_application_accepted' : 'mission_application_refused',
      title: accepted ? 'Candidature acceptée' : 'Candidature refusée',
      message: accepted
        ? `Votre candidature pour « ${missionTitle} » a été acceptée. Vous pouvez échanger avec le commerçant dans vos discussions.`
        : `Votre candidature pour « ${missionTitle} » a été refusée.`,
      referenceId: missionId,
    });
  }

  /** Résultat d'un retrait Mobile Money (payout FedaPay). Une seule notification par issue. */
  async notifyWithdrawal(merchantId: number, retraitId: number, amount: number, sent: boolean, reason?: string | null) {
    await this.insertOnce({
      userId: merchantId,
      eventKey: `retrait-${retraitId}-${sent ? 'sent' : 'failed'}`,
      type: sent ? 'withdrawal_sent' : 'withdrawal_failed',
      title: sent ? 'Retrait envoyé' : 'Retrait échoué',
      message: sent
        ? `${Number(amount).toLocaleString('fr-FR')} XOF ont été envoyés sur votre compte Mobile Money.`
        : `Le retrait de ${Number(amount).toLocaleString('fr-FR')} XOF n’a pas abouti${reason ? ` : ${reason}` : ''}. Le montant est de nouveau disponible dans votre portefeuille.`,
      referenceId: retraitId,
    });
    if (!sent) await this.notifyAdmins(`admin-retrait-${retraitId}-failed`, 'admin_withdrawal_failed', 'Un retrait a échoué',
      `Un retrait de ${fcfa(amount)} n’a pas abouti${reason ? ` : ${reason}` : ''}.`, retraitId);
  }

  /** Événement du service de livraison (nouvelle livraison, prise en charge, attribution…). eventKey rend l'envoi idempotent. */
  async notifyDeliveryEvent(userId: number, eventKey: string, type: string, title: string, message: string, livraisonId: number) {
    await this.insertOnce({ userId, eventKey, type, title, message, referenceId: livraisonId });
  }

  /** Opportunité mise en ligne après paiement : le commerçant et l'administration sont prévenus. */
  async notifyMissionPublished(merchantId: number | undefined, missionId: number, missionTitle: string, amount: number) {
    if (merchantId) await this.insertOnce({
      userId: merchantId, eventKey: `mission-${missionId}-published`, type: 'mission_published', title: 'Opportunité publiée',
      message: `« ${missionTitle} » est en ligne. Vous serez prévenu à chaque candidature.`, referenceId: missionId,
    });
    await this.notifyAdmins(`admin-mission-${missionId}-published`, 'admin_mission', 'Nouvelle opportunité publiée',
      `« ${missionTitle} » est en ligne (${fcfa(amount)} encaissés).`, missionId);
  }

  /**
   * Nouveau message : une seule notification non lue par discussion (la dernière), pour que le chiffre du menu
   * soit le nombre de discussions à lire et que la cloche ne soit pas noyée.
   */
  async notifyMessage(recipientIds: number[], discussionId: number, messageId: number, senderName: string, content: string) {
    for (const userId of new Set(recipientIds)) {
      await this.notifications.delete({ userId, type: 'message_new', referenceId: discussionId, readAt: IsNull() });
      await this.insertOnce({
        userId, eventKey: `message-${messageId}`, type: 'message_new', title: `Message de ${senderName}`,
        message: content.length > 120 ? `${content.slice(0, 117)}…` : content, referenceId: discussionId,
      });
    }
  }

  /** Prévient tous les administrateurs. Ne fait jamais échouer l'action d'origine (paiement, signalement…). */
  async notifyAdmins(eventKey: string, type: string, title: string, message: string, referenceId: number | null) {
    try {
      const admins = await this.notifications.manager.getRepository(Utilisateur).find({ where: { role: UserRole.ADMIN }, select: { id: true } });
      for (const admin of admins) await this.insertOnce({ userId: admin.id, eventKey, type, title, message, referenceId });
    } catch (error) {
      this.logger.warn(`Administrateurs non prévenus (${eventKey}) : ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async insertOnce(data: Pick<Notification, 'userId' | 'eventKey' | 'type' | 'title' | 'message' | 'referenceId'>, ring = true) {
    const result = await this.notifications.createQueryBuilder()
      .insert()
      .into(Notification)
      .values({ ...data, readAt: null })
      .orIgnore()
      .returning('id')
      .execute();
    // Déjà enregistrée : le téléphone a déjà sonné. Sans attendre : l'envoi ne doit pas ralentir un paiement.
    const [created] = (result.raw ?? []) as Array<{ id: number }>;
    if (created && ring) void this.push.send(data.userId, { id: created.id, type: data.type, title: data.title, message: data.message });
  }
}
