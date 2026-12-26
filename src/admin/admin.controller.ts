import { BadRequestException, Controller, Get, Put, Post, Patch, Delete, Param, UploadedFiles, UploadedFile, UseGuards, UseInterceptors, Body } from '@nestjs/common';
import { FileFieldsInterceptor, FileInterceptor } from '@nestjs/platform-express';
import { imageUpload } from '../upload/safe-storage';
import { AdminService } from './admin.service';
import { AdminGuard } from './admin.guard';
import { OrderStatusService } from './order-status.service';
import { Public } from '../auth/public.decorator';

@Controller()
export class AdminController {
  constructor(private readonly admin: AdminService, private readonly orderStatus: OrderStatusService) {}

  @Get('admin/users')
  @UseGuards(AdminGuard)
  async users() {
    return this.admin.getUsers();
  }

  @Get('admin/dashboard-stats')
  @UseGuards(AdminGuard)
  dashboardStats() {
    return this.admin.getDashboardStats();
  }

  @Get('admin/orders')
  @UseGuards(AdminGuard)
  async orders() {
    return this.admin.getOrders();
  }

  @Patch('admin/orders/:id/complete')
  @UseGuards(AdminGuard)
  async completeOrder(@Param('id') id: string) {
    return this.orderStatus.changeStatus(Number(id), 'terminee');
  }

  /** Changement de statut par l'admin (voir ORDER_TRANSITIONS pour les règles). */
  @Patch('admin/orders/:id/status')
  @UseGuards(AdminGuard)
  async changeOrderStatus(@Param('id') id: string, @Body() body: { statut?: string }) {
    return this.orderStatus.changeStatus(Number(id), body?.statut);
  }

  @Get('admin/wallet')
  @UseGuards(AdminGuard)
  async wallet() {
    return this.admin.getPlatformWallet();
  }

  @Get('site-settings')
  @Public()
  siteSettings() {
    return this.admin.getSiteSettings();
  }

  @Get('about/team')
  @Public()
  aboutTeam() { return this.admin.getAboutTeam(); }

  @Post('admin/about/team')
  @UseGuards(AdminGuard)
  @UseInterceptors(FileInterceptor('photo', imageUpload({ prefix: 'about-' })))
  async createAboutTeamMember(@Body() body: { name: string; role: string; bio?: string; position?: number }, @UploadedFile() photo?: Express.Multer.File) {
    try { return await this.admin.saveAboutTeamMember(body, photo?.filename); }
    catch (error) { throw new BadRequestException(error instanceof Error ? error.message : 'Impossible de créer ce profil.'); }
  }

  @Patch('admin/about/team/:id')
  @UseGuards(AdminGuard)
  @UseInterceptors(FileInterceptor('photo', imageUpload({ prefix: 'about-' })))
  async updateAboutTeamMember(@Param('id') id: string, @Body() body: { name: string; role: string; bio?: string; position?: number }, @UploadedFile() photo?: Express.Multer.File) {
    try { return await this.admin.saveAboutTeamMember(body, photo?.filename, Number(id)); }
    catch (error) { throw new BadRequestException(error instanceof Error ? error.message : 'Impossible de modifier ce profil.'); }
  }

  @Delete('admin/about/team/:id')
  @UseGuards(AdminGuard)
  async deleteAboutTeamMember(@Param('id') id: string) {
    try { return await this.admin.deleteAboutTeamMember(Number(id)); }
    catch (error) { throw new BadRequestException(error instanceof Error ? error.message : 'Impossible de supprimer ce profil.'); }
  }

  @Get('admin/merchants')
  @UseGuards(AdminGuard)
  merchants() { return this.admin.getMerchants(); }

  @Get('admin/merchants/:id/products')
  @UseGuards(AdminGuard)
  async merchantProducts(@Param('id') id: string) {
    try { return await this.admin.getMerchantProducts(Number(id)); }
    catch (error) { throw new BadRequestException(error instanceof Error ? error.message : 'Impossible de charger les produits du marchand.'); }
  }

  @Get('admin/carousel-products')
  @UseGuards(AdminGuard)
  carouselProducts() { return this.admin.getCarouselProducts(); }

  @Put('admin/site-settings')
  @UseGuards(AdminGuard)
  @UseInterceptors(FileFieldsInterceptor([
    { name: 'heroImagesFiles', maxCount: 3 },
  ], imageUpload({ prefix: 'site-' }, { fileSize: 8 * 1024 * 1024 })))
  async updateSiteSettings(
    @Body() body: { heroImages?: string; carouselProductIds?: string },
    @UploadedFiles() files: { heroImagesFiles?: Express.Multer.File[] },
  ) {
    try { return await this.admin.updateSiteSettings(body, files ?? {}); }
    catch (error) { throw new BadRequestException(error instanceof Error ? error.message : 'Impossible d’enregistrer les réglages du site.'); }
  }
}
