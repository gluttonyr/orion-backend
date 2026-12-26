import { Body, Controller, Get, Headers, HttpCode, InternalServerErrorException, Logger, Param, ParseIntPipe, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { CinetpayService } from './cinetpay.service';
import { FedaPayService, type FedaPayCheckoutDto } from './fedapay.service';
import { TransactionService } from '../transaction/transaction.service';
import { TransactionStatus } from '../transaction/transaction.model';
import { UtilisateurService } from '../utilisateur/utilisateur.service';
import { Public } from '../auth/public.decorator';
import { Roles } from '../auth/roles.decorator';
import { CurrentUser, type CurrentUserClaims } from '../auth/current-user.decorator';
import { RetraitService } from './retrait.service';
import { LivraisonService } from '../livraison/livraison.service';

@Controller('paiement')
export class PaiementController {
  private readonly logger = new Logger(PaiementController.name);

  constructor(
    private readonly cinetpayService: CinetpayService,
    private readonly fedapayService: FedaPayService,
    private readonly transactionService: TransactionService,
    private readonly utilisateurService: UtilisateurService,
    private readonly retraitService: RetraitService,
    private readonly livraisonService: LivraisonService,
  ) {}

  // --- Retraits commerçants (payout FedaPay vers Mobile Money) ---
  @Get('retraits/options')
  @Roles('COMMERCANT')
  retraitOptions() { return this.retraitService.modes(); }

  @Get('retraits')
  @Roles('COMMERCANT')
  async mesRetraits(@CurrentUser() user: CurrentUserClaims) {
    const [retraits, soldes] = await Promise.all([this.retraitService.list(user.id), this.retraitService.soldes(user.id)]);
    return { soldes, retraits };
  }

  @Post('retraits')
  @Roles('COMMERCANT')
  @HttpCode(201)
  demanderRetrait(@Body() body: { montant?: number; mode?: string; telephone?: string }, @CurrentUser() user: CurrentUserClaims) {
    return this.retraitService.request(user.id, body);
  }

  @Post('retraits/:id/actualiser')
  @Roles('COMMERCANT')
  @HttpCode(200)
  actualiserRetrait(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: CurrentUserClaims) {
    return this.retraitService.refresh(user.id, id);
  }

  // --- Caisse d'un service de livraison (frais des livraisons terminées, retrait par un gestionnaire) ---
  @Get('livraison/caisse')
  @Roles('GESTIONNAIRE_LIVRAISON')
  async caisseLivraison(@CurrentUser() user: CurrentUserClaims) {
    const context = await this.livraisonService.managerContext(user.id);
    const { service } = context;
    const [retraits, soldes, revenus] = await Promise.all([this.retraitService.listDelivery(service.id), this.retraitService.deliverySoldes(service.id), this.livraisonService.earnings(context)]);
    return { soldes, retraits, ...revenus, options: this.retraitService.modes() };
  }

  @Post('livraison/retraits')
  @Roles('GESTIONNAIRE_LIVRAISON')
  @HttpCode(201)
  async retraitLivraison(@Body() body: { montant?: number; mode?: string; telephone?: string }, @CurrentUser() user: CurrentUserClaims) {
    const { service } = await this.livraisonService.managerContext(user.id);
    return this.retraitService.requestForDelivery(user.id, service.id, body);
  }

  @Post('livraison/retraits/:id/actualiser')
  @Roles('GESTIONNAIRE_LIVRAISON')
  @HttpCode(200)
  async actualiserRetraitLivraison(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: CurrentUserClaims) {
    const { service } = await this.livraisonService.managerContext(user.id);
    return this.retraitService.refresh(user.id, id, service.id);
  }

  private publicTransaction<T extends { paymentToken?: unknown; notifyToken?: unknown }>(transaction: T) {
    const { paymentToken: _paymentToken, notifyToken: _notifyToken, ...safeTransaction } = transaction;
    return safeTransaction;
  }

  @Post('fedapay/init-payment')
  async initFedaPayPayment(
    @Body() body: FedaPayCheckoutDto,
    @Headers('authorization') authorization: string,
  ) {
    const token = authorization?.replace(/^Bearer\s+/i, '');
    if (!token) throw new UnauthorizedException('Connecte-toi pour payer une commande');
    const user = await this.utilisateurService.findloggedUser(token);
    return this.fedapayService.initPayment(body, user.id);
  }

  @Post('fedapay/mission/:id/publication')
  async initMissionPublicationPayment(
    @Param('id') id: string,
    @Body() body: { platform?: 'web' | 'mobile' },
    @Headers('authorization') authorization: string,
  ) {
    const token = authorization?.replace(/^Bearer\s+/i, '');
    if (!token) throw new UnauthorizedException('Connecte-toi pour publier une mission');
    const user = await this.utilisateurService.findloggedUser(token);
    return this.fedapayService.initMissionPublicationPayment(Number(id), user.id, body?.platform);
  }

  @Post('fedapay/webhook')
  @Public()
  @HttpCode(200)
  async fedapayWebhook(
    @Req() request: RawBodyRequest<Request>,
    @Headers('x-fedapay-signature') signature: string,
  ) {
    this.logger.log(`FedaPay webhook request received (rawBody=${Boolean(request.rawBody)}, signature=${Boolean(signature)}).`);
    if (!request.rawBody) {
      this.logger.error('FedaPay webhook has no raw body; signature verification cannot run.');
      throw new InternalServerErrorException('Nest rawBody support must be enabled to validate FedaPay webhooks');
    }
    return this.fedapayService.handleWebhook(request.rawBody, signature);
  }

  @Get('fedapay/check/:reference')
  @Public()
  async checkFedaPay(@Param('reference') reference: string) {
    return this.publicTransaction(await this.fedapayService.check(reference));
  }

  // Les anciennes routes CinetPay (notify / check) ont été retirées : tous les paiements passent par FedaPay.

}
