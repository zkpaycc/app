import axios from 'axios';

describe('GET /', () => {
  it('returns expected data', async () => {
    const res = await axios.get(`/`);

    expect(res.status).toBe(200);
    expect(res.data).toEqual({});
  });
});
