# Speed Bike Motos - Sales & Payment Management System

## Overview

Full-stack sales management application for a Tunisian motorcycle dealership (Speed Bike Motos). Manages vehicle sales, stock, receptions, delivery notes (BLs), invoices (factures), reservations, and client records.

Key features:
- Sales tracking with monthly payment schedules
- Stock management with serial numbers and purchase prices
- Receptions (incoming stock) management
- New Bons de Livraison (BLs) with full CRUD — client linking fixed, purchase price shown as reference
- Historical BLs (delivery_note_lines) with full CRUD — create, edit, delete, print
- Factures — full CRUD: create from existing BLs (livraisons + historical), no serial numbers shown, +1 TND timbre, multi-BL regrouping, delete with BL unlinking
- Client management
- Reservation and order tracking

## User Preferences

Preferred communication style: Simple, everyday language.

## System Architecture

### Frontend Architecture
- **Framework**: React 18 with TypeScript
- **Routing**: Wouter (lightweight React router)
- **State Management**: TanStack React Query for server state
- **UI Components**: Shadcn/ui component library built on Radix UI primitives
- **Styling**: Tailwind CSS with custom CSS variables for theming
- **Build Tool**: Vite with custom plugins for Replit integration

### Backend Architecture
- **Runtime**: Node.js with Express
- **Language**: TypeScript (ESM modules)
- **API Pattern**: RESTful API with Zod validation
- **Database ORM**: Drizzle ORM with PostgreSQL dialect
- **Session Management**: Express sessions with connect-pg-simple for PostgreSQL session storage

### Data Layer
- **Database**: PostgreSQL
- **Schema Definition**: Drizzle ORM schema in `shared/schema.ts`
- **Migrations**: Drizzle Kit for schema migrations (`drizzle-kit push`)
- **Key Entity**: Sales table with JSONB column for flexible monthly payment data storage

### Shared Code Architecture
- `shared/schema.ts`: Database schema, Zod validation schemas, and TypeScript types
- `shared/routes.ts`: API route definitions with input/output type contracts
- Path aliases configured: `@/` for client code, `@shared/` for shared code

### Build System
- Development: `tsx` for TypeScript execution
- Production: Custom build script using esbuild (server) and Vite (client)
- Output: Bundled to `dist/` directory with server as CommonJS and client as static files

## External Dependencies

### Database
- **PostgreSQL**: Primary data store (required `DATABASE_URL` environment variable)
- **Drizzle ORM**: Query builder and schema management
- **connect-pg-simple**: PostgreSQL session store for Express

### UI Framework
- **Radix UI**: Headless component primitives (dialogs, dropdowns, tooltips, etc.)
- **Shadcn/ui**: Pre-styled component library
- **Lucide React**: Icon library
- **date-fns**: Date formatting and manipulation

### Data Management
- **TanStack React Query**: Server state synchronization
- **React Hook Form**: Form state management
- **Zod**: Runtime type validation

### Build & Development
- **Vite**: Frontend build tool with HMR
- **esbuild**: Server bundling for production
- **Tailwind CSS**: Utility-first CSS framework
## Phase 9 — Motos vs Accessories (April 2026)

Sales now carry a `product_type` column (`"moto"` | `"accessory"`), auto-derived
by the storage layer from the presence of `chassis_number`:

- **Motos**: price comes exclusively from the validated invoice (BL client).
  Without an invoice, `price_source = "pending"` and the sale is excluded from
  revenue. Triggers the "vente(s) en attente de facture" alert.
- **Accessories** (helmets, oils, ...): no chassis, no BL required.
  `price_source = "sale"` with `sell_price` set from the manual price input in
  CreateSaleDialog. Never marked pending. Included in stats revenue via a
  separate aggregation in `/api/statistiques`.

UI:
- `CreateSaleDialog`: when chassis is empty, switches to "Mode Accessoire" with
  a manual price input; otherwise shows the "Mode Moto — prix défini par la
  facture" notice.
- `SalesTable`: badge column shows `Moto · Facture`, `Accessoire · Vente`, or
  `En attente de facture`. Edit dialog allows price editing only for
  accessories; motos remain locked to the invoice.
- Cohérence tab (Statistiques): unchanged — already iterates motos only,
  accessories never appear.
