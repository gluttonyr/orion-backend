import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Header, Headers, Param, Post, Put, Query, StreamableFile, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { VenteService } from './vente.service';
import { Vente } from './vente.model';
import { CinetpayService } from '../paiement/cinetpay.service';
import { Roles } from '../auth/roles.decorator';

@Controller('vente')
export class VenteController {
  constructor(
    private readonly venteService: VenteService,
    private readonly cinetpayService: CinetpayService,
    private readonly jwt: JwtService,
  ) {}

  private async getSession(authorization?: string, role?: 'COMMERCANT' | 'UTILISATEUR' | 'ADMIN') {
    const token = authorization?.replace(/^Bearer\s+/i, '');
    if (!token) throw new UnauthorizedException('Authentification requise.');
    let claims: { sub?: number; role?: string };
    try { claims = await this.jwt.verifyAsync(token); }
    catch { throw new UnauthorizedException('Session invalide ou expirée.'); }
    if (!claims.sub || (role && claims.role !== role)) throw new ForbiddenException('Accès non autorisé.');
    return Number(claims.sub);
  }

  // Une vente se crée uniquement par le paiement FedaPay (/paiement/fedapay/init-payment) : pas de création directe.

  // GET ALL
  @Get('mes-achats')
  async findMyPurchases(@Headers('authorization') authorization: string) {
    const userId = await this.getSession(authorization);
    return this.venteService.findByUtilisateur(userId);
  }

  @Get('mes-achats/:id/facture')
  @Header('Cache-Control', 'private, no-store')
  async downloadInvoice(@Param('id') id: string, @Headers('authorization') authorization: string) {
    const { pdf, fileName } = await this.venteService.invoice(await this.getSession(authorization), Number(id));
    return new StreamableFile(pdf, { type: 'application/pdf', disposition: `attachment; filename="${fileName}"` });
  }

  @Get('seller/analytics')
  @Roles('COMMERCANT')
  async getSellerAnalytics(
    @Headers('authorization') authorization: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.venteService.getMerchantAnalytics(await this.getSession(authorization, 'COMMERCANT'), from, to);
  }

  @Get('seller/wallet')
  @Roles('COMMERCANT')
  async getSellerWallet(@Headers('authorization') authorization: string) {
    return this.venteService.walletForMerchant(await this.getSession(authorization, 'COMMERCANT'));
  }

  @Get('seller/remises')
  @Roles('COMMERCANT')
  async getSellerOrders(@Headers('authorization') authorization: string) {
    return this.venteService.findMerchantSales(await this.getSession(authorization, 'COMMERCANT'));
  }

  @Post('seller/remises/:id/qr')
  @Roles('COMMERCANT')
  async generateHandoverQr(@Param('id') id: string, @Headers('authorization') authorization: string) {
    return this.venteService.generateHandoverQr(await this.getSession(authorization, 'COMMERCANT'), Number(id));
  }

  @Post('remise/confirm')
  async confirmHandover(@Body() body: { content?: string; venteId?: number }, @Headers('authorization') authorization: string) {
    return this.venteService.confirmHandover(await this.getSession(authorization), body?.content ?? '', Number(body?.venteId));
  }

  @Get()
  @Roles('ADMIN')
  async findAll(@Headers('authorization') authorization: string) {
    await this.getSession(authorization, 'ADMIN');
    return this.venteService.findAll();
  }

  // GET ONE
  @Get(':id')
  @Roles('ADMIN')
  async findOne(@Param('id') id: string) {
    return this.venteService.findOne(Number(id));
  }

  // UPDATE
  @Put(':id')
  @Roles('ADMIN')
  async update(
    @Param('id') id: string,
    @Body() body: { statut?: string },
  ) {
    if (body?.statut !== 'terminee' || Object.keys(body).some((key) => key !== 'statut')) {
      throw new BadRequestException('L’administration peut uniquement terminer une commande non terminée.');
    }
    return this.venteService.update(Number(id), { statut: 'terminee' });
  }

  // DELETE
  @Delete(':id')
  @Roles('ADMIN')
  async remove(@Param('id') id: string) {
    return this.venteService.remove(Number(id));
  }
}
export { Vente };

