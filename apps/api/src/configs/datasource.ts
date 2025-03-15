import 'dotenv/config';
import { DataSource, DataSourceOptions } from 'typeorm';

import { typeormConfig } from './typeorm.config';

const datasource = new DataSource({
  ...(typeormConfig as DataSourceOptions),
  ...{
    migrations: ['apps/api/src/migrations/*{.ts,.js}'],
    cli: {
      migrationsDir: 'apps/api/src/migrations',
    },
  },
});
datasource.initialize();
export default datasource;
