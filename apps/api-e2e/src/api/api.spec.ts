import axios from 'axios';

describe('GET /', () => {
  it('returns expected data', async () => {
    const res = await axios.get(`/`);

    expect(res.status).toBe(200);
    expect(res.data).toEqual({
      message: 'AKo2p6c9CYbfZemqTV0caqKRK1TGSr94AAAAAAAAAAE',
      chainId: 11155111,
      target: '0xa73d0986df65e9aa4d5d1c6aa2912b54c64abf78',
      salt: '0x1',
    });
  });
});
