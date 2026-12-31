export const AuxiliaryModel = {
  bindSlot() {
    return {
      async resolve() {
        throw new Error('auxiliary model must not be called by merge tests');
      },
    };
  },
};
