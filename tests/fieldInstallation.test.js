const { lookupState, missingCustomerFields, fileTokenOf } = require('../src/services/fieldInstallationService');

const me = 'u-me';

describe('field installation: account state', () => {
  it('is NEW when the disco has no such account', () => {
    expect(lookupState(null, me)).toEqual({ state: 'NEW' });
  });

  it('is AVAILABLE when pending and unassigned', () => {
    expect(lookupState({ status: 'PENDING', assigned_to: null }, me)).toEqual({ state: 'AVAILABLE' });
  });

  it('is YOURS when already your open job', () => {
    expect(lookupState({ status: 'ASSIGNED', assigned_to: me }, me).state).toBe('YOURS');
    expect(lookupState({ status: 'IN_PROGRESS', assigned_to: me }, me).state).toBe('YOURS');
  });

  it('is UNAVAILABLE, with a reason, for everything else', () => {
    const reason = (job) => lookupState(job, me).reason;
    expect(lookupState({ status: 'ASSIGNED', assigned_to: 'u-other' }, me).state).toBe('UNAVAILABLE');
    expect(reason({ status: 'ASSIGNED', assigned_to: 'u-other' })).toMatch(/another installer/);
    expect(reason({ status: 'INSTALLED', assigned_to: me })).toMatch(/already been installed/);
    expect(reason({ status: 'EXPORTED', assigned_to: 'u-other' })).toMatch(/already been installed/);
    expect(reason({ status: 'CANCELLED', assigned_to: null })).toMatch(/cancelled/);
    expect(reason({ status: 'FAILED', assigned_to: me })).toMatch(/marked failed/);
  });
});

describe('field installation: new customer details', () => {
  it('requires name, phone and address', () => {
    expect(missingCustomerFields({ customerName: 'Ada', customerPhone: ' ', customerAddress: '' }))
      .toEqual(['customerPhone', 'customerAddress']);
    expect(missingCustomerFields({ customerName: 'Ada', customerPhone: '0803', customerAddress: '1 Rd' })).toEqual([]);
  });
});

describe('field installation: photo link', () => {
  it('reads the token from our own file links only', () => {
    const token = '3f2a1c9e-0b7d-4e5f-9a8b-1c2d3e4f5a6b';
    expect(fileTokenOf(`https://api.memetering.com/api/v1/files/${token}`)).toBe(token);
    expect(fileTokenOf('https://example.com/photo.jpg')).toBeNull();
    expect(fileTokenOf(null)).toBeNull();
  });
});
