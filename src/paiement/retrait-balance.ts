import type { EntityManager } from 'typeorm';
import { VenteRemise } from '../vente/vente-remise.model';
import { Retrait } from './retrait.model';

/** Délai de sécurité entre la libération d'un montant (scan du QR de remise) et la possibilité de le retirer. */
export const RETRAIT_DELAI_HEURES = 24;

export type SoldesRetrait = {
  /** Total libéré par les remises confirmées (avant retraits). */
  libere: number;
  /** Part libérée depuis moins de 24 h : visible mais pas encore retirable. */
  enAttenteDelai: number;
  /** Date à laquelle le prochain montant en attente devient retirable (null s'il n'y en a pas). */
  prochaineDisponibilite: string | null;
  enCours: number;
  retire: number;
  /** Montant retirable maintenant = libéré depuis plus de 24 h − retraits en cours ou envoyés. */
  disponible: number;
};

/**
 * Calcul unique du solde retirable, partagé par le portefeuille et les retraits.
 * Exemple : 5 000 libérés hier + 5 500 libérés il y a une heure -> 5 000 retirables, 5 500 « disponibles demain ».
 */
export async function computeSoldesRetrait(manager: EntityManager, merchantId: number, now = new Date()): Promise<SoldesRetrait> {
  const threshold = new Date(now.getTime() - RETRAIT_DELAI_HEURES * 3600_000);
  const released = await manager.createQueryBuilder(VenteRemise, 'remise')
    .select('remise.montant', 'montant')
    // dateRemise est posée au scan du QR ; updatedAt sert de repli pour les anciennes remises.
    .addSelect('COALESCE(remise.dateRemise, remise.updatedAt)', 'liberation')
    .where('remise.commercantId = :merchantId AND remise.statut = :statut', { merchantId, statut: 'liberee' })
    .getRawMany<{ montant: string; liberation: string | Date }>();

  let libere = 0;
  let mature = 0;
  let nextRelease: number | null = null;
  for (const row of released) {
    const amount = Number(row.montant ?? 0);
    const releasedAt = new Date(row.liberation).getTime();
    libere += amount;
    if (Number.isFinite(releasedAt) && releasedAt <= threshold.getTime()) {
      mature += amount;
    } else {
      const availableAt = (Number.isFinite(releasedAt) ? releasedAt : now.getTime()) + RETRAIT_DELAI_HEURES * 3600_000;
      nextRelease = nextRelease === null ? availableAt : Math.min(nextRelease, availableAt);
    }
  }

  const rows = await manager.createQueryBuilder(Retrait, 'retrait')
    .select('retrait.statut', 'statut').addSelect('COALESCE(SUM(retrait.montant), 0)', 'total')
    .where('retrait.commercantId = :merchantId AND retrait.beneficiaire = \'commercant\' AND retrait.statut IN (:...statuts)', { merchantId, statuts: ['en_cours', 'envoye'] })
    .groupBy('retrait.statut')
    .getRawMany<{ statut: string; total: string }>();
  const enCours = Number(rows.find((row) => row.statut === 'en_cours')?.total ?? 0);
  const retire = Number(rows.find((row) => row.statut === 'envoye')?.total ?? 0);

  return {
    libere,
    enAttenteDelai: libere - mature,
    prochaineDisponibilite: nextRelease === null ? null : new Date(nextRelease).toISOString(),
    enCours,
    retire,
    disponible: Math.max(0, mature - enCours - retire),
  };
}
