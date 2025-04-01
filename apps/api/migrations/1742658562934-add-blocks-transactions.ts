import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddBlocksTransactions1742658562934 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
        CREATE TABLE IF NOT EXISTS blocks (
            number BIGINT NOT NULL,
            chain_id INTEGER NOT NULL,
            status TEXT NOT NULL,
            attempt INTEGER DEFAULT 0 NOT NULL,
            PRIMARY KEY (chain_id, number)
        );

        CREATE TABLE IF NOT EXISTS transactions (
            id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
            chain_id INTEGER NOT NULL,
            block_number BIGINT NOT NULL,
            hash TEXT NOT NULL,
            channel_id BIGINT NOT NULL REFERENCES channels(id),
            from_address CITEXT NOT NULL,
            to_address CITEXT NOT NULL,
            token_contract_address TEXT,
            amount NUMERIC(50, 0) NOT NULL,
            timestamp BIGINT NOT NULL,
            status TEXT NOT NULL,
            updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP NOT NULL,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP NOT NULL,
            FOREIGN KEY (chain_id, block_number) REFERENCES blocks (chain_id, number)
        );

        CREATE INDEX IF NOT EXISTS transactions_chain_id_block_number_idx ON transactions (chain_id, block_number);
        CREATE INDEX IF NOT EXISTS transactions_channel_id_idx ON transactions (channel_id);
        CREATE INDEX IF NOT EXISTS transactions_from_address_idx ON transactions (from_address);
        CREATE INDEX IF NOT EXISTS transactions_to_address_idx ON transactions (to_address);
        CREATE INDEX IF NOT EXISTS transactions_created_at_idx ON transactions (created_at);

        CREATE UNIQUE INDEX transactions_unique_idx ON transactions (hash, from_address, to_address, COALESCE(token_contract_address, ''));

        CREATE OR REPLACE FUNCTION notify_new_record()
        RETURNS TRIGGER AS $$
        DECLARE
            channel_name text;
            payload json;
        BEGIN
            channel_name := 'new_' || TG_TABLE_NAME;
            payload := row_to_json(NEW);
            
            -- Send notification on table-specific channel
            PERFORM pg_notify(
                channel_name,
                json_build_object(
                    'table_name', TG_TABLE_NAME,
                    'operation', TG_OP,
                    'record', payload
                )::text
            );
            
            RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;

        CREATE OR REPLACE TRIGGER transactions_record_change_trigger
            AFTER INSERT OR UPDATE ON transactions
            FOR EACH ROW 
            EXECUTE FUNCTION notify_new_record();
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
        DROP TRIGGER IF EXISTS transactions_record_change_trigger ON transactions;
        DROP FUNCTION IF EXISTS notify_new_record;

        DROP TABLE IF EXISTS transactions;
        DROP TABLE IF EXISTS blocks;
        DROP TABLE IF EXISTS chains;
    `);
  }
}
