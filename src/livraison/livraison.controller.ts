import { BadRequestException, Body, Controller, Get, HttpCode, Param, ParseIntPipe, Patch, Post, Query, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { unlink } from 'fs/promises';
import { Roles } from '../auth/roles.decorator';
import { CurrentUser, type CurrentUserClaims } from '../auth/current-user.decorator';
import { AdminGuard } from '../admin/admin.guard';
import { imageUpload } from '../upload/safe-storage';
import { readPoint } from './tarif-livraison';
import { DELIVERY_FILTERS, LivraisonService, type DeliveryFilter } from './livraison.service';

const logoUpload = FileInterceptor('logo', imageUpload({ folder: 'services-livraison', prefix: 'service-' }));
const photoUpload = FileInterceptor('photo', imageUpload({ folder: 'profile', prefix: 'livreur-' }));

/** Garde la photo seulement si le compte a bien été enregistré. */
async function withPhoto<T>(photo: Express.Multer.File | undefined, save: (path?: string) => Promise<T>) {
  try { return await save(photo && `profile/${photo.filename}`); }
  catch (error) { if (photo) await unlink(photo.path).catch(() => undefined); throw error; }
}

@Controller()
export class LivraisonController {
  constructor(private readonly livraisons: LivraisonService) {}

  // --- Administration Orion : services de livraison partenaires
  @Get('admin/services-livraison')
  @UseGuards(AdminGuard)
  services() { return this.livraisons.listServices(); }

  @Post('admin/services-livraison')
  @UseGuards(AdminGuard)
  @UseInterceptors(logoUpload)
  createService(@Body() body: Record<string, unknown>, @UploadedFile() logo?: Express.Multer.File) {
    return this.livraisons.saveService(body, logo?.filename);
  }

  @Patch('admin/services-livraison/:id')
  @UseGuards(AdminGuard)
  @UseInterceptors(logoUpload)
  updateService(@Param('id', ParseIntPipe) id: number, @Body() body: Record<string, unknown>, @UploadedFile() logo?: Express.Multer.File) {
    return this.livraisons.saveService(body, logo?.filename, id);
  }

  @Post('admin/services-livraison/:id/gestionnaires')
  @UseGuards(AdminGuard)
  createManager(@Param('id', ParseIntPipe) id: number, @Body() body: Record<string, unknown>) {
    return this.livraisons.createManager(id, body);
  }

  /** Nouveau lien pour un gestionnaire qui n'a pas encore choisi son mot de passe (lien perdu ou expiré). */
  @Post('admin/gestionnaires-livraison/:id/lien')
  @UseGuards(AdminGuard)
  @HttpCode(200)
  managerLink(@Param('id', ParseIntPipe) id: number) { return this.livraisons.managerLink(id); }

  // --- Gestionnaire d'un service de livraison
  @Get('livraison/apercu')
  @Roles('GESTIONNAIRE_LIVRAISON')
  async overview(@CurrentUser() user: CurrentUserClaims) {
    return this.livraisons.overview(await this.livraisons.managerContext(user.id));
  }

  @Get('livraison/livraisons')
  @Roles('GESTIONNAIRE_LIVRAISON')
  async deliveries(@CurrentUser() user: CurrentUserClaims, @Query('filtre') filter?: string) {
    const value = (DELIVERY_FILTERS as readonly string[]).includes(filter ?? '') ? filter as DeliveryFilter : 'toutes';
    return this.livraisons.listDeliveries(await this.livraisons.managerContext(user.id), value);
  }

  @Post('livraison/livraisons/:id/prendre-en-charge')
  @Roles('GESTIONNAIRE_LIVRAISON')
  async claim(@CurrentUser() user: CurrentUserClaims, @Param('id', ParseIntPipe) id: number, @Body() body: { livreurId?: unknown }) {
    return this.livraisons.claim(await this.livraisons.managerContext(user.id), id, body?.livreurId);
  }

  @Patch('livraison/livraisons/:id/attribuer')
  @Roles('GESTIONNAIRE_LIVRAISON')
  async assign(@CurrentUser() user: CurrentUserClaims, @Param('id', ParseIntPipe) id: number, @Body() body: { livreurId?: unknown }) {
    return this.livraisons.assign(await this.livraisons.managerContext(user.id), id, body?.livreurId);
  }

  /** Où en est le livreur sur la carte, comme pour le client. */
  @Get('livraison/livraisons/:id/suivi')
  @Roles('GESTIONNAIRE_LIVRAISON')
  async managerTracking(@CurrentUser() user: CurrentUserClaims, @Param('id', ParseIntPipe) id: number, @Query('trajet') known?: string) {
    return this.livraisons.managerTracking(await this.livraisons.managerContext(user.id), id, known);
  }

  @Get('livraison/livreurs')
  @Roles('GESTIONNAIRE_LIVRAISON')
  async couriers(@CurrentUser() user: CurrentUserClaims) {
    return this.livraisons.listCouriers(await this.livraisons.managerContext(user.id));
  }

  @Post('livraison/livreurs')
  @Roles('GESTIONNAIRE_LIVRAISON')
  @UseInterceptors(photoUpload)
  createCourier(@CurrentUser() user: CurrentUserClaims, @Body() body: Record<string, unknown>, @UploadedFile() photo?: Express.Multer.File) {
    return withPhoto(photo, async (path) => this.livraisons.createCourier(await this.livraisons.managerContext(user.id), body, path));
  }

  @Patch('livraison/livreurs/:id')
  @Roles('GESTIONNAIRE_LIVRAISON')
  @UseInterceptors(photoUpload)
  updateCourier(@CurrentUser() user: CurrentUserClaims, @Param('id', ParseIntPipe) id: number, @Body() body: Record<string, unknown>, @UploadedFile() photo?: Express.Multer.File) {
    return withPhoto(photo, async (path) => this.livraisons.updateCourier(await this.livraisons.managerContext(user.id), id, body, path));
  }

  @Get('livraison/statistiques')
  @Roles('GESTIONNAIRE_LIVRAISON')
  async statistics(@CurrentUser() user: CurrentUserClaims, @Query('periode') period?: string) {
    return this.livraisons.statistics(await this.livraisons.managerContext(user.id), period);
  }

  // --- Livreur (site et app)
  @Get('livreur/livraisons')
  @Roles('LIVREUR')
  async myDeliveries(@CurrentUser() user: CurrentUserClaims) {
    return this.livraisons.courierDeliveries(await this.livraisons.courierContext(user.id));
  }

  @Patch('livreur/disponibilite')
  @Roles('LIVREUR')
  async availability(@CurrentUser() user: CurrentUserClaims, @Body() body: { disponible?: unknown }) {
    return this.livraisons.setAvailability(await this.livraisons.courierContext(user.id), body?.disponible);
  }

  @Patch('livreur/livraisons/:id/etape')
  @Roles('LIVREUR')
  async advance(@CurrentUser() user: CurrentUserClaims, @Param('id', ParseIntPipe) id: number, @Body() body: { statut?: unknown }) {
    return this.livraisons.advance(await this.livraisons.courierContext(user.id), id, body?.statut);
  }

  /** Position du téléphone du livreur, envoyée toutes les 5 s tant qu'il a un colis et que l'app est ouverte. */
  @Post('livreur/position')
  @HttpCode(200)
  @Roles('LIVREUR')
  async position(@CurrentUser() user: CurrentUserClaims, @Body() body: { latitude?: unknown; longitude?: unknown; trajet?: unknown; source?: unknown }) {
    const point = readPoint(body?.latitude, body?.longitude);
    if (!point) throw new BadRequestException('Position absente.');
    return this.livraisons.savePosition(await this.livraisons.courierContext(user.id), point, body?.trajet, body?.source === 'web');
  }

  /** Remise au client : contenu du QR scanné ou code à 6 chiffres. */
  @Post('livreur/livraisons/:id/remise')
  @Roles('LIVREUR')
  async handOver(@CurrentUser() user: CurrentUserClaims, @Param('id', ParseIntPipe) id: number, @Body() body: { code?: unknown }) {
    return this.livraisons.handOver(await this.livraisons.courierContext(user.id), id, body?.code);
  }

  // --- Prix de livraison
  @Get('admin/tarif-livraison')
  @UseGuards(AdminGuard)
  grille() { return this.livraisons.getGrille(); }

  @Patch('admin/tarif-livraison')
  @UseGuards(AdminGuard)
  setGrille(@Body() body: Record<string, unknown>) { return this.livraisons.setGrille(body); }

  /** Devis affiché au client avant de payer ; le paiement recalcule le même prix côté serveur. */
  @Post('livraison/devis')
  quote(@Body() body: { produitIds?: unknown; latitude?: unknown; longitude?: unknown }) {
    const point = readPoint(body?.latitude, body?.longitude);
    if (!point) throw new BadRequestException('Placez votre point de livraison sur la carte.');
    if (!Array.isArray(body?.produitIds)) throw new BadRequestException('Aucun produit à livrer.');
    return this.livraisons.quote(body.produitIds as number[], point);
  }

  /** Où récupérer les articles d'un panier (étape « retrait » du paiement). */
  @Post('livraison/boutiques')
  @HttpCode(200)
  pickupShops(@Body() body: { produitIds?: unknown }) {
    if (!Array.isArray(body?.produitIds)) throw new BadRequestException('Aucun produit dans cette commande.');
    return this.livraisons.pickupShops(body.produitIds as number[]);
  }

  // --- Client
  @Get('livraison/mes-livraisons')
  async customerDeliveries(@CurrentUser() user: CurrentUserClaims) {
    return this.livraisons.customerDeliveries(user.id);
  }

  /** Suivi en direct, réservé au client de la commande. « trajet » : version du tracé déjà reçue, pour ne pas le renvoyer. */
  @Get('livraison/mes-livraisons/:id/suivi')
  async tracking(@CurrentUser() user: CurrentUserClaims, @Param('id', ParseIntPipe) id: number, @Query('trajet') known?: string) {
    return this.livraisons.customerTracking(user.id, id, known);
  }
}
