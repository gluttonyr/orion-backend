import { BadRequestException, Body, Controller, Get, HttpCode, Param, ParseIntPipe, Patch, Post, Query, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { extname, join } from 'path';
import { existsSync, mkdirSync } from 'fs';
import { Roles } from '../auth/roles.decorator';
import { CurrentUser, type CurrentUserClaims } from '../auth/current-user.decorator';
import { AdminGuard } from '../admin/admin.guard';
import { getUploadRoot } from '../upload/upload-root';
import { readPoint } from './tarif-livraison';
import { DELIVERY_FILTERS, LivraisonService, type DeliveryFilter } from './livraison.service';

const logoUpload = FileInterceptor('logo', {
  storage: diskStorage({
    destination: (_req, _file, callback) => {
      const directory = join(getUploadRoot(), 'services-livraison');
      if (!existsSync(directory)) mkdirSync(directory, { recursive: true });
      callback(null, directory);
    },
    filename: (_req, file, callback) => callback(null, `service-${Date.now()}-${Math.round(Math.random() * 1e9)}${extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, callback) => callback(file.mimetype.startsWith('image/') ? null : new BadRequestException('Le logo doit être une image.'), file.mimetype.startsWith('image/')),
});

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
  async claim(@CurrentUser() user: CurrentUserClaims, @Param('id', ParseIntPipe) id: number) {
    return this.livraisons.claim(await this.livraisons.managerContext(user.id), id);
  }

  @Patch('livraison/livraisons/:id/attribuer')
  @Roles('GESTIONNAIRE_LIVRAISON')
  async assign(@CurrentUser() user: CurrentUserClaims, @Param('id', ParseIntPipe) id: number, @Body() body: { livreurId?: unknown }) {
    return this.livraisons.assign(await this.livraisons.managerContext(user.id), id, body?.livreurId);
  }

  @Get('livraison/livreurs')
  @Roles('GESTIONNAIRE_LIVRAISON')
  async couriers(@CurrentUser() user: CurrentUserClaims) {
    return this.livraisons.listCouriers(await this.livraisons.managerContext(user.id));
  }

  @Post('livraison/livreurs')
  @Roles('GESTIONNAIRE_LIVRAISON')
  async createCourier(@CurrentUser() user: CurrentUserClaims, @Body() body: Record<string, unknown>) {
    return this.livraisons.createCourier(await this.livraisons.managerContext(user.id), body);
  }

  @Patch('livraison/livreurs/:id')
  @Roles('GESTIONNAIRE_LIVRAISON')
  async updateCourier(@CurrentUser() user: CurrentUserClaims, @Param('id', ParseIntPipe) id: number, @Body() body: Record<string, unknown>) {
    return this.livraisons.updateCourier(await this.livraisons.managerContext(user.id), id, body);
  }

  @Get('livraison/statistiques')
  @Roles('GESTIONNAIRE_LIVRAISON')
  async statistics(@CurrentUser() user: CurrentUserClaims, @Query('periode') period?: string) {
    return this.livraisons.statistics(await this.livraisons.managerContext(user.id), period);
  }

  // --- Livreur (app mobile)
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
}
